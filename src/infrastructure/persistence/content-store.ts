import { mkdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { regularFeedOccupant, regularFeedDay } from "../../domain/content/instagram-daily-quota.js";
import { publicationRevisionFor, withPublicationReadyEvent } from "../../domain/content/publication-events.js";
import {
  type ContentInput,
  type ContentItem,
  type ContentPatch,
  type ContentStatus,
  type Database,
  type InstagramMetricObservation,
  type InstagramAccountObservation,
  slugify,
} from "../../domain/content/types.js";

export interface ContentRepository {
  list(status?: ContentStatus): Promise<ContentItem[]>;
  listPublicationEventCandidates(afterId: string | undefined, limit: number): Promise<ContentItem[]>;
  get(id: string): Promise<ContentItem | undefined>;
  findByIdempotencyKey(key: string): Promise<ContentItem | undefined>;
  create(input: ContentInput): Promise<ContentItem>;
  update(
    id: string,
    patch: ContentPatch &
      Partial<
        Pick<
          ContentItem,
          | "remoteIds"
          | "publishedAt"
          | "lastError"
          | "attempts"
          | "nextAttemptAt"
          | "containerId"
          | "publishedMediaId"
          | "instagramPublicationState"
          | "instagramMetrics"
          | "instagramMediaPublishedAt"
          | "instagramRemoval"
          | "instagramRemovalAttempt"
          | "editorialAiReview"
          | "socialRenderExpectedUpdatedAt"
          | "socialRenderSourceFingerprint"
          | "editorialLaneKey"
        >
      >,
  ): Promise<ContentItem | undefined>;
  updateIfStatus(
    id: string,
    expectedStatus: ContentItem["status"],
    patch: ContentPatch &
      Partial<
        Pick<
          ContentItem,
          | "remoteIds"
          | "publishedAt"
          | "lastError"
          | "attempts"
          | "nextAttemptAt"
          | "containerId"
          | "publishedMediaId"
          | "instagramPublicationState"
          | "instagramMetrics"
          | "instagramMediaPublishedAt"
          | "instagramRemoval"
          | "instagramRemovalAttempt"
          | "editorialAiReview"
          | "socialRenderExpectedUpdatedAt"
          | "socialRenderSourceFingerprint"
          | "editorialLaneKey"
        >
      >,
    expectedUpdatedAt?: string,
  ): Promise<ContentItem | undefined>;
  recordEditorialAiReview(input: {
    id: string;
    expectedRevision: string;
    decision: "accepted" | "rejected";
    reason: string;
    reviewerId: string;
    idempotencyKey: string;
    reviewedAt: string;
    dailyStoryLaneKeys?: string[];
  }): Promise<{ status: "recorded" | "stale" | "conflict"; item?: ContentItem }>;
  claimInstagramRemoval(id: string, attemptId: string, staleBefore: string): Promise<boolean>;
  releaseInstagramRemoval(id: string, attemptId: string): Promise<void>;
  recordInstagramMetrics(id: string, observation: InstagramMetricObservation): Promise<boolean>;
  recordInstagramAccount(observation: InstagramAccountObservation): Promise<void>;
  instagramAccounts(): Promise<InstagramAccountObservation[]>;
  remove(id: string): Promise<boolean>;
  claimForPublishing(id: string, extraReason?: string): Promise<ContentItem | undefined>;
  claimInstagramDailyQuota(day: string, id: string): Promise<boolean>;
  releaseInstagramDailyQuota(day: string, id: string): Promise<void>;
  claimInstagramDailyExtraQuota(day: string, id: string, scheduledAt: string): Promise<boolean>;
  releaseInstagramDailyExtraQuota(day: string, id: string): Promise<void>;
  markInstagramPublishAttempt(id: string): Promise<boolean>;
  recordInstagramPublishSuccess(id: string, mediaId: string): Promise<void>;
  beginInstagramRepost(key: string, resourceKey: string, requestHash: string): Promise<IdempotentOperationResult>;
  completeInstagramRepost(key: string, result: unknown): Promise<void>;
  incrementViews(id: string): Promise<ContentItem | undefined>;
}

export type IdempotentOperationResult =
  { status: "started" } | { status: "pending" } | { status: "completed"; result: unknown } | { status: "conflict" };

type InstagramRepostOperation = {
  key: string;
  resourceKey: string;
  requestHash: string;
  status: "pending" | "completed";
  result?: unknown;
};

export class ContentStore implements ContentRepository {
  private readonly file: string;
  private readonly lock: string;
  private readonly instagramRepostOperationsFile: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir = process.env.DATA_DIR ?? path.resolve("data")) {
    this.file = path.join(dataDir, "content.json");
    this.lock = path.join(dataDir, ".content.lock");
    this.instagramRepostOperationsFile = path.join(dataDir, "content-instagram-repost-operations.json");
  }

  private async read(): Promise<Database> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<Database>;
      return {
        instagramDailyQuotas: parsed.instagramDailyQuotas ?? {},
        instagramDailyExtraQuotas: parsed.instagramDailyExtraQuotas ?? {},
        instagramAccountObservations: parsed.instagramAccountObservations ?? [],
        contents: (parsed.contents ?? []).map((item) => ({
          ...item,
          attempts: item.attempts ?? 0,
          nextAttemptAt: item.nextAttemptAt ?? null,
          containerId: item.containerId ?? null,
          publishedMediaId: item.publishedMediaId ?? null,
          viewCount: item.viewCount ?? 0,
          instagramMetrics: item.instagramMetrics ?? null,
        })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { contents: [] };
    }
  }

  private async write(database: Database): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(database, null, 2)}\n`, "utf8");
    await rename(temp, this.file);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const locked = () => this.withFileLock(operation);
    const next = this.queue.then(locked, locked);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async withFileLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const deadline = Date.now() + 5_000;
    while (true) {
      try {
        await mkdir(this.lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const lockInfo = await stat(this.lock).catch(() => null);
        if (!lockInfo) continue;
        const lockAge = Date.now() - lockInfo.mtimeMs;
        if (lockAge > 30_000) await rmdir(this.lock).catch(() => undefined);
        if (Date.now() >= deadline) throw new Error("No se pudo obtener el bloqueo de escritura del contenido");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      return await operation();
    } finally {
      await rmdir(this.lock).catch(() => undefined);
    }
  }

  async list(status?: ContentStatus): Promise<ContentItem[]> {
    const { contents } = await this.read();
    return contents
      .filter((item) => !status || item.status === status)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async listPublicationEventCandidates(afterId: string | undefined, limit: number): Promise<ContentItem[]> {
    return (await this.read()).contents
      .filter((item) => item.publicationEvents?.some((event) => event.name === "publication.ready_for_review"))
      .filter((item) => !afterId || item.id > afterId)
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, limit);
  }

  async get(id: string): Promise<ContentItem | undefined> {
    return (await this.read()).contents.find((item) => item.id === id);
  }

  async findByIdempotencyKey(key: string): Promise<ContentItem | undefined> {
    return (await this.read()).contents.find((item) => item.idempotencyKey === key);
  }

  async create(input: ContentInput): Promise<ContentItem> {
    return this.serialize(async () => {
      const database = await this.read();
      if (input.idempotencyKey) {
        const existing = database.contents.find((item) => item.idempotencyKey === input.idempotencyKey);
        if (existing) return existing;
      }
      const now = new Date().toISOString();
      const item: ContentItem = {
        ...input,
        id: randomUUID(),
        slug: input.slug || slugify(input.title),
        createdAt: now,
        updatedAt: now,
        publishedAt: null,
        remoteIds: {},
        lastError: null,
        attempts: 0,
        nextAttemptAt: null,
        containerId: null,
        publishedMediaId: null,
        viewCount: 0,
        instagramMetrics: null,
      };
      database.contents.push(item);
      await this.write(database);
      return item;
    });
  }

  async update(
    id: string,
    patch: ContentPatch &
      Partial<
        Pick<
          ContentItem,
          | "remoteIds"
          | "publishedAt"
          | "lastError"
          | "attempts"
          | "nextAttemptAt"
          | "containerId"
          | "publishedMediaId"
          | "instagramPublicationState"
          | "instagramMetrics"
          | "instagramMediaPublishedAt"
          | "instagramRemoval"
          | "instagramRemovalAttempt"
        >
      >,
  ): Promise<ContentItem | undefined> {
    return this.serialize(async () => {
      const database = await this.read();
      const index = database.contents.findIndex((item) => item.id === id);
      if (index < 0) return undefined;
      const current = database.contents[index]!;
      const updated: ContentItem = withPublicationReadyEvent({
        ...current,
        ...patch,
        id: current.id,
        slug: patch.slug || (patch.title ? slugify(patch.title) : current.slug),
        updatedAt: new Date().toISOString(),
      });
      database.contents[index] = updated;
      await this.write(database);
      return updated;
    });
  }

  async updateIfStatus(
    id: string,
    expectedStatus: ContentItem["status"],
    patch: ContentPatch &
      Partial<
        Pick<
          ContentItem,
          | "remoteIds"
          | "publishedAt"
          | "lastError"
          | "attempts"
          | "nextAttemptAt"
          | "containerId"
          | "publishedMediaId"
          | "instagramPublicationState"
          | "instagramMetrics"
          | "instagramMediaPublishedAt"
          | "instagramRemoval"
          | "instagramRemovalAttempt"
          | "editorialAiReview"
          | "socialRenderExpectedUpdatedAt"
          | "socialRenderSourceFingerprint"
          | "editorialLaneKey"
        >
      >,
    expectedUpdatedAt?: string,
  ): Promise<ContentItem | undefined> {
    return this.serialize(async () => {
      const database = await this.read();
      const index = database.contents.findIndex(
        (item) =>
          item.id === id &&
          item.status === expectedStatus &&
          (!expectedUpdatedAt || item.updatedAt === expectedUpdatedAt),
      );
      if (index < 0) return undefined;
      const current = database.contents[index]!;
      const updated: ContentItem = withPublicationReadyEvent({
        ...current,
        ...patch,
        id: current.id,
        slug: patch.slug || (patch.title ? slugify(patch.title) : current.slug),
        updatedAt: new Date().toISOString(),
      });
      database.contents[index] = updated;
      await this.write(database);
      return updated;
    });
  }

  async recordEditorialAiReview(input: {
    id: string;
    expectedRevision: string;
    decision: "accepted" | "rejected";
    reason: string;
    reviewerId: string;
    idempotencyKey: string;
    reviewedAt: string;
    dailyStoryLaneKeys?: string[];
  }): Promise<{ status: "recorded" | "stale" | "conflict"; item?: ContentItem }> {
    return this.serialize(async () => {
      const database = await this.read();
      const index = database.contents.findIndex((item) => item.id === input.id);
      if (index < 0) return { status: "stale" };
      const current = database.contents[index]!;
      const previous = current.editorialAiReview;
      if (previous?.idempotencyKey === input.idempotencyKey) {
        const sameRequest =
          previous.revision === input.expectedRevision &&
          previous.decision === input.decision &&
          previous.reason === input.reason &&
          previous.reviewerId === input.reviewerId;
        return sameRequest ? { status: "recorded", item: current } : { status: "conflict" };
      }
      if (previous?.revision === input.expectedRevision) return { status: "conflict" };
      if (current.status !== "draft" || publicationRevisionFor(current) !== input.expectedRevision)
        return { status: "stale" };
      const editorialLaneKey = input.dailyStoryLaneKeys?.find(
        (key) => !database.contents.some((item) => item.id !== current.id && item.editorialLaneKey === key),
      );
      if (input.dailyStoryLaneKeys?.length && !editorialLaneKey) return { status: "conflict" };
      const updated = {
        ...current,
        ...(editorialLaneKey ? { editorialLaneKey } : {}),
        ...(input.decision === "accepted" ? { status: "approved" as const } : {}),
        editorialAiReview: {
          decision: input.decision,
          revision: input.expectedRevision,
          reason: input.reason,
          reviewerId: input.reviewerId,
          idempotencyKey: input.idempotencyKey,
          reviewedAt: input.reviewedAt,
        },
        updatedAt: input.reviewedAt,
      };
      database.contents[index] = updated;
      await this.write(database);
      return { status: "recorded", item: updated };
    });
  }

  async claimInstagramRemoval(id: string, attemptId: string, staleBefore: string): Promise<boolean> {
    return this.serialize(async () => {
      const database = await this.read();
      const index = database.contents.findIndex(
        (item) =>
          item.id === id &&
          item.status === "published" &&
          item.instagramRemoval?.status !== "owner_reported" &&
          item.instagramRemoval?.status !== "removed" &&
          (!item.instagramRemovalAttempt || item.instagramRemovalAttempt.startedAt < staleBefore),
      );
      if (index < 0) return false;
      const current = database.contents[index]!;
      database.contents[index] = {
        ...current,
        instagramRemovalAttempt: { attemptId, startedAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      };
      await this.write(database);
      return true;
    });
  }

  async releaseInstagramRemoval(id: string, attemptId: string): Promise<void> {
    await this.serialize(async () => {
      const database = await this.read();
      const index = database.contents.findIndex(
        (item) => item.id === id && item.instagramRemovalAttempt?.attemptId === attemptId,
      );
      if (index < 0) return;
      database.contents[index] = {
        ...database.contents[index]!,
        instagramRemovalAttempt: null,
        updatedAt: new Date().toISOString(),
      };
      await this.write(database);
    });
  }

  async recordInstagramMetrics(id: string, observation: InstagramMetricObservation): Promise<boolean> {
    return this.serialize(async () => {
      const database = await this.read();
      const item = database.contents.find(
        (entry) => entry.id === id && entry.remoteIds.instagram === observation.mediaId,
      );
      if (!item) return false;
      const history = item.instagramMetricObservations ?? [];
      if (
        !history.some(
          (entry) => entry.mediaId === observation.mediaId && entry.metrics.fetchedAt === observation.metrics.fetchedAt,
        )
      ) {
        item.instagramMetricObservations = [...history, observation]
          .sort((a, b) => a.metrics.fetchedAt.localeCompare(b.metrics.fetchedAt))
          .slice(-48);
      }
      if (!item.instagramMetrics || item.instagramMetrics.fetchedAt <= observation.metrics.fetchedAt)
        item.instagramMetrics = observation.metrics;
      await this.write(database);
      return true;
    });
  }

  async recordInstagramAccount(observation: InstagramAccountObservation): Promise<void> {
    await this.serialize(async () => {
      const database = await this.read();
      const hour = observation.fetchedAt.slice(0, 13);
      const history = database.instagramAccountObservations ?? [];
      if (!history.some((entry) => entry.accountId === observation.accountId && entry.fetchedAt.slice(0, 13) === hour))
        history.push(observation);
      const cutoff = Date.parse(observation.fetchedAt) - 35 * 86_400_000;
      database.instagramAccountObservations = history.filter((entry) => Date.parse(entry.fetchedAt) >= cutoff);
      await this.write(database);
    });
  }

  async instagramAccounts(): Promise<InstagramAccountObservation[]> {
    return (await this.read()).instagramAccountObservations ?? [];
  }

  async remove(id: string): Promise<boolean> {
    return this.serialize(async () => {
      const database = await this.read();
      const count = database.contents.length;
      database.contents = database.contents.filter((item) => item.id !== id);
      if (database.contents.length === count) return false;
      await this.write(database);
      return true;
    });
  }

  async claimInstagramDailyQuota(day: string, id: string): Promise<boolean> {
    return this.serialize(async () => {
      const database = await this.read();
      const quotas = (database.instagramDailyQuotas ??= {});
      const occupant = regularFeedOccupant(database.contents, day);
      if (occupant && occupant.id !== id) return false;
      const owner = quotas[day];
      if (owner && owner !== id) {
        const item = database.contents.find((entry) => entry.id === owner);
        if (
          item &&
          (item.status === "publishing" ||
            item.instagramPublicationState === "attempting" ||
            item.instagramPublicationState === "uncertain" ||
            regularFeedDay(item) === day)
        )
          return false;
      }
      quotas[day] = id;
      await this.write(database);
      return true;
    });
  }

  async releaseInstagramDailyQuota(day: string, id: string): Promise<void> {
    await this.serialize(async () => {
      const database = await this.read();
      if (database.instagramDailyQuotas?.[day] !== id) return;
      delete database.instagramDailyQuotas[day];
      await this.write(database);
    });
  }

  async claimInstagramDailyExtraQuota(day: string, id: string, scheduledAt: string): Promise<boolean> {
    return this.serialize(async () => {
      const database = await this.read();
      const quotas = (database.instagramDailyExtraQuotas ??= {});
      const current = quotas[day];
      if (current) return current.id === id && current.scheduledAt === scheduledAt;
      quotas[day] = { id, scheduledAt };
      await this.write(database);
      return true;
    });
  }

  async releaseInstagramDailyExtraQuota(day: string, id: string): Promise<void> {
    return this.serialize(async () => {
      const database = await this.read();
      if (database.instagramDailyExtraQuotas?.[day]?.id !== id) return;
      delete database.instagramDailyExtraQuotas[day];
      await this.write(database);
    });
  }

  async claimForPublishing(id: string, extraReason?: string): Promise<ContentItem | undefined> {
    return this.serialize(async () => {
      const database = await this.read();
      const index = database.contents.findIndex(
        (item) =>
          item.id === id &&
          ["approved", "scheduled", "failed"].includes(item.status) &&
          !item.instagramPublicationState,
      );
      if (index < 0) return undefined;
      const current = database.contents[index]!;
      const updated = {
        ...current,
        status: "publishing" as const,
        ...(extraReason ? { instagramDailyExtraReason: extraReason } : {}),
        attempts: current.attempts ?? 0,
        updatedAt: new Date().toISOString(),
      };
      database.contents[index] = updated;
      await this.write(database);
      return updated;
    });
  }

  async markInstagramPublishAttempt(id: string): Promise<boolean> {
    return this.serialize(async () => {
      const database = await this.read();
      const item = database.contents.find(
        (entry) => entry.id === id && entry.status === "publishing" && !entry.instagramPublicationState,
      );
      if (!item) return false;
      item.instagramPublicationState = "attempting";
      item.updatedAt = new Date().toISOString();
      await this.write(database);
      return true;
    });
  }

  async recordInstagramPublishSuccess(id: string, mediaId: string): Promise<void> {
    await this.serialize(async () => {
      const database = await this.read();
      const item = database.contents.find((entry) => entry.id === id);
      if (!item) throw new Error("Contenido no encontrado al guardar la publicación de Instagram");
      item.instagramPublicationState = "published";
      item.remoteIds = { ...item.remoteIds, instagram: mediaId };
      item.publishedMediaId = mediaId;
      item.updatedAt = new Date().toISOString();
      await this.write(database);
    });
  }

  async beginInstagramRepost(
    key: string,
    resourceKey: string,
    requestHash: string,
  ): Promise<IdempotentOperationResult> {
    return this.serialize(async () => {
      let operations: InstagramRepostOperation[] = [];
      try {
        operations = JSON.parse(
          await readFile(this.instagramRepostOperationsFile, "utf8"),
        ) as InstagramRepostOperation[];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const existing = operations.find((operation) => operation.key === key);
      if (existing) {
        if (existing.requestHash !== requestHash) return { status: "conflict" };
        if (existing.status === "completed") return { status: "completed", result: existing.result };
        return { status: "pending" };
      }
      if (operations.some((operation) => operation.resourceKey === resourceKey && operation.status === "pending")) {
        return { status: "pending" };
      }
      operations.push({ key, resourceKey, requestHash, status: "pending" });
      await mkdir(path.dirname(this.instagramRepostOperationsFile), { recursive: true });
      const temporary = `${this.instagramRepostOperationsFile}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(operations)}\n`, "utf8");
      await rename(temporary, this.instagramRepostOperationsFile);
      return { status: "started" };
    });
  }

  async completeInstagramRepost(key: string, result: unknown): Promise<void> {
    await this.serialize(async () => {
      let operations: InstagramRepostOperation[];
      try {
        operations = JSON.parse(
          await readFile(this.instagramRepostOperationsFile, "utf8"),
        ) as InstagramRepostOperation[];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Operación idempotente no encontrada");
        throw error;
      }
      const operation = operations.find((item) => item.key === key);
      if (!operation || operation.status !== "pending") throw new Error("Operación idempotente no encontrada");
      operation.status = "completed";
      operation.result = result;
      const temporary = `${this.instagramRepostOperationsFile}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(operations)}\n`, "utf8");
      await rename(temporary, this.instagramRepostOperationsFile);
    });
  }

  async incrementViews(id: string): Promise<ContentItem | undefined> {
    return this.serialize(async () => {
      const database = await this.read();
      const item = database.contents.find((entry) => entry.id === id);
      if (!item) return undefined;
      item.viewCount = (item.viewCount ?? 0) + 1;
      item.updatedAt = new Date().toISOString();
      await this.write(database);
      return item;
    });
  }
}
