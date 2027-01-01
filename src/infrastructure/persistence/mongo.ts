import { regularFeedOccupant, regularFeedDay } from "../../domain/content/instagram-daily-quota.js";
import { createHash, randomUUID } from "node:crypto";
import { publicationReadyEventFor, publicationRevisionFor } from "../../domain/content/publication-events.js";
import { MongoClient, type Collection, type Db } from "mongodb";
import { ContentManager } from "../../application/content-manager.js";
import { PressManager } from "../../application/press-manager.js";
import { PlatformManager } from "../../application/platform-manager.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import {
  slugify,
  type ContentInput,
  type ContentItem,
  type ContentPatch,
  type ContentStatus,
} from "../../domain/content/types.js";
import {
  emptyMediaKit,
  type Accreditation,
  type AccreditationInput,
  type ContactInput,
  type ContactItem,
  type Coverage,
  type CoverageInput,
  type EventInput,
  type EventItem,
  type MediaKit,
  type PressDatabase,
  type ReplacementApplication,
  type ReplacementApplicationInput,
  type ReplacementSearch,
  type ReplacementSearchInput,
} from "../../domain/press/types.js";
import type { ContentRepository } from "./content-store.js";
import type { IdempotentOperationResult, PressRepository } from "./press-store.js";
import type { DirectoryRepository } from "./directory-store.js";
import type { DirectoryInput, DirectoryItem, DirectoryPatch } from "../../domain/directory/types.js";
import {
  workspaceId,
  type AuthSession,
  type ActiveUser,
  type ManagedUser,
  type ManagedUserInput,
  type RefreshRotationResult,
  type UserDirectory,
} from "../../interfaces/http/security.js";
import { MongoMonetizationStore } from "./monetization-store.js";
import { MonetizationManager } from "../../application/monetization-manager.js";
import { MongoMcpOAuthStore } from "../../interfaces/mcp/oauth.js";
import { MediaAssetService, MediaGatewayClient } from "../integrations/media-storage.js";
import { MongoMediaAssetStore } from "./mongo-media-assets.js";
import { createInstagramConnectionStore, type MongoInstagramConnectionStore } from "./instagram-connections.js";
import { MongoEditorialVoiceStore } from "./editorial-voice-mongo.js";
import { MetaPublisher } from "../integrations/meta.js";
import {
  createInstagramTrustedCollaboratorStore,
  type MongoInstagramTrustedCollaboratorStore,
} from "./instagram-trusted-collaborators.js";
import { MongoMailStore } from "./mail-store.js";
import {
  emptyPlatformDatabase,
  type CoverageApplication,
  type CoverageApplicationInput,
  type CoverageRequest,
  type CoverageRequestInput,
  type ForumPost,
  type ForumPostInput,
  type ForumThread,
  type ForumThreadInput,
  type InsuranceRequest,
  type InsuranceRequestInput,
  type MarketplaceListing,
  type MarketplaceListingInput,
  type PhotographerProfile,
  type PhotographerProfileInput,
  type PlatformDatabase,
  type TransportOffer,
  type TransportOfferInput,
  type TransportRequest,
  type TransportRequestInput,
} from "../../domain/platform/types.js";
import type { PlatformRepository } from "./platform-store.js";
import { MongoSocialTemplateStore, type SocialSettingsDoc } from "./social-templates.js";
import { MongoSocialSeriesStore } from "./social-series.js";
import {
  editorialCatalog,
  editorialCandidateSchema,
  editorialFeedSchema,
  type EditorialCandidate,
  type EditorialCatalogRepository,
  type EditorialFeed,
} from "../../domain/content/editorial-catalog.js";
import { AiNewsManager, type AiNewsStore } from "../../application/ai-news-manager.js";
import type { EditorialAutomationRun } from "../../application/editorial-scheduler.js";
import { MongoBugReportStore } from "./mongo-bug-reports.js";
import { BugReportManager } from "../../application/bug-report-manager.js";
import type { NewsSource, ScrapedItem } from "../../domain/ai-news/types.js";
import { mongoNewsItemToScrapedItem } from "./mongo-news-mapper.js";

type MongoRecord = Record<string, unknown> & { _id: string };

class MongoAiNewsStore implements AiNewsStore {
  constructor(
    private readonly sources: Collection<MongoRecord>,
    private readonly items: Collection<MongoRecord>,
    private readonly automation: Collection<MongoRecord>,
  ) {}
  async init() {
    await Promise.all([
      this.sources.createIndex({ url: 1, name: 1 }, { unique: true }),
      this.items.createIndex({ topic: 1, scrapedAt: -1 }),
      this.items.createIndex({ url: 1 }, { unique: true }),
    ]);
  }
  async listSources(): Promise<NewsSource[]> {
    return (await this.sources.find().sort({ name: 1 }).toArray()).map(
      ({ _id, ...item }) => ({ ...item, id: _id }) as unknown as NewsSource,
    );
  }
  async saveSource(source: NewsSource) {
    const { id, ...fields } = source;
    await this.sources.updateOne({ _id: id }, { $set: fields, $setOnInsert: { _id: id } }, { upsert: true });
  }
  async removeSource(id: string) {
    const result = await this.sources.deleteOne({ _id: id });
    return result.deletedCount > 0;
  }
  async listItems(topic?: string, limit = 100): Promise<ScrapedItem[]> {
    return (
      await this.items
        .find(topic ? { topic } : {})
        .sort({ scrapedAt: -1 })
        .limit(limit)
        .toArray()
    ).map(mongoNewsItemToScrapedItem);
  }
  async findItemsByUrls(urls: string[]): Promise<ScrapedItem[]> {
    if (!urls.length) return [];
    return (await this.items.find({ url: { $in: urls } }).toArray()).map(mongoNewsItemToScrapedItem);
  }
  async findItemsByIds(ids: string[]): Promise<ScrapedItem[]> {
    if (!ids.length) return [];
    const found = (await this.items.find({ _id: { $in: ids } }).toArray()).map(mongoNewsItemToScrapedItem);
    const byId = new Map(found.map((item) => [item.id, item]));
    return ids.flatMap((id) => {
      const item = byId.get(id);
      return item ? [item] : [];
    });
  }
  async saveItems(items: ScrapedItem[]) {
    if (!items.length) return;
    await this.items.bulkWrite(
      items.map((item) => ({
        updateOne: {
          filter: { url: item.url },
          update: {
            $set: {
              sourceId: item.sourceId,
              sourceName: item.sourceName,
              topic: item.topic,
              title: item.title,
              summary: item.summary,
              scrapedAt: item.scrapedAt,
            },
            $setOnInsert: { _id: item.id, url: item.url },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
  async beginWeeklyRun(weekKey: string) {
    const now = timestamps();
    try {
      await this.automation.insertOne({ _id: weekKey, status: "running", startedAt: now, updatedAt: now });
      return { claimed: true, existing: [] };
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const existing = await this.automation.findOne({ _id: weekKey });
        const runIsStale =
          existing?.status === "running" &&
          typeof existing.updatedAt === "string" &&
          Date.now() - Date.parse(existing.updatedAt) > 30 * 60_000;
        if (existing?.status === "failed" || runIsStale) {
          const retry = await this.automation.updateOne(
            { _id: weekKey, status: existing.status, updatedAt: existing.updatedAt },
            { $set: { status: "running", updatedAt: now, errorType: null } },
          );
          return {
            claimed: retry.modifiedCount === 1,
            existing: Array.isArray(existing.notes)
              ? (existing.notes as Array<{ id: string; title: string; index: number }>)
              : [],
          };
        }
        return {
          claimed: false,
          existing: Array.isArray(existing?.notes)
            ? (existing.notes as Array<{ id: string; title: string; index: number }>)
            : [],
        };
      }
      throw error;
    }
  }
  async saveWeeklyRunProgress(weekKey: string, notes: Array<{ id: string; title: string; index: number }>) {
    await this.automation.updateOne(
      { _id: weekKey },
      {
        $set: {
          status: "running",
          updatedAt: timestamps(),
          notes,
        },
      },
    );
  }
  async completeWeeklyRun(
    weekKey: string,
    notes: Array<{ id: string; title: string; index: number }>,
    outcome?: { outcome: string; rejectionCounts: Record<string, number> },
  ) {
    await this.automation.updateOne(
      { _id: weekKey },
      {
        $set: {
          status: "completed",
          completedAt: timestamps(),
          updatedAt: timestamps(),
          notes,
          ...(outcome ? { outcome: outcome.outcome, rejectionCounts: outcome.rejectionCounts } : {}),
        },
      },
    );
  }
  async failWeeklyRun(weekKey: string, errorType: string) {
    await this.automation.updateOne(
      { _id: weekKey },
      { $set: { status: "failed", errorType, updatedAt: timestamps() } },
    );
  }
  async weeklyRunStatus(): ReturnType<NonNullable<AiNewsStore["weeklyRunStatus"]>> {
    const runs = await this.automation.find().sort({ _id: -1 }).limit(14).toArray();
    if (!runs.length) return null;
    return runs.map((run) => ({
      week: String(run._id),
      status: String(run.status ?? "unknown"),
      completedAt: typeof run.completedAt === "string" ? run.completedAt : null,
      notes: Array.isArray(run.notes) ? (run.notes as Array<{ id: string; title: string; index?: number }>) : [],
      ...(typeof run.outcome === "string" ? { outcome: run.outcome as EditorialAutomationRun["outcome"] } : {}),
      ...(run.rejectionCounts && typeof run.rejectionCounts === "object"
        ? { rejectionCounts: run.rejectionCounts as Record<string, number> }
        : {}),
    }));
  }
  async weeklyRunHistory(weekStartKey: string): ReturnType<NonNullable<AiNewsStore["weeklyRunHistory"]>> {
    const weekEnd = new Date(weekStartKey + "T12:00:00Z");
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);
    const weekEndKey = weekEnd.toISOString().slice(0, 10);
    const runs = await this.automation
      .find({ _id: { $gte: weekStartKey, $lt: weekEndKey } })
      .sort({ _id: 1 })
      .toArray();
    return runs.map((run) => ({
      date: String(run._id),
      notes: Array.isArray(run.notes)
        ? (run.notes as Awaited<ReturnType<NonNullable<AiNewsStore["weeklyRunHistory"]>>>[number]["notes"])
        : [],
    }));
  }
}

class MongoEditorialCatalogStore implements EditorialCatalogRepository {
  constructor(
    private readonly feeds: Collection<MongoRecord>,
    private readonly candidates: Collection<MongoRecord>,
  ) {}
  async init() {
    // MongoDB creates the unique _id index for every collection automatically.
    // Re-declaring it with unique:true is rejected by supported server versions.
    await this.candidates.createIndex({ publishedAt: -1 });
  }
  async get() {
    return {
      catalog: editorialCatalog,
      feeds: (await this.feeds.find().sort({ name: 1 }).toArray()).map(
        ({ _id, ...item }) => ({ ...item, id: _id }) as unknown as EditorialFeed,
      ),
    };
  }
  async saveFeed(input: EditorialFeed) {
    const feed = editorialFeedSchema.parse(input);
    const { id, ...fields } = feed;
    await this.feeds.updateOne({ _id: id }, { $set: fields, $setOnInsert: { _id: id } }, { upsert: true });
  }
  async removeFeed(id: string) {
    return (await this.feeds.deleteOne({ _id: id })).deletedCount > 0;
  }
  async saveCandidates(inputs: EditorialCandidate[]) {
    for (const input of inputs) {
      const item = editorialCandidateSchema.parse(input);
      await this.candidates.updateOne({ _id: item.id }, { $set: { ...item, _id: item.id } }, { upsert: true });
    }
  }
  async listCandidates(limit = 100) {
    return (await this.candidates.find().sort({ publishedAt: -1 }).limit(limit).toArray()).map(
      ({ _id, ...item }) => ({ ...item, id: _id }) as unknown as EditorialCandidate,
    );
  }
}
const timestamps = () => new Date().toISOString();
const cleanPatch = (patch: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));

/** MongoDB adapter for the editorial collection. IDs remain strings so API/MCP contracts do not change. */
export class MongoContentStore implements ContentRepository {
  constructor(
    private readonly collection: Collection<MongoRecord>,
    private readonly instagramRepostOperations: Collection<MongoRecord>,
    private readonly instagramAccountObservations: Collection<MongoRecord>,
    private readonly instagramDailyQuotas: Collection<MongoRecord>,
  ) {}

  async init() {
    await Promise.all([
      this.collection.createIndex({ status: 1, updatedAt: -1 }),
      this.collection.createIndex({ slug: 1 }, { unique: true }),
      this.collection.createIndex({ scheduledAt: 1, status: 1 }),
      this.collection.createIndex({ idempotencyKey: 1 }, { unique: true, sparse: true }),
      this.collection.createIndex({ editorialLaneKey: 1 }, { unique: true, sparse: true }),
      this.collection.createIndex({ "publicationEvents.name": 1, _id: 1 }),
      this.instagramAccountObservations.createIndex({ fetchedAt: 1 }),
      this.instagramRepostOperations.createIndex(
        { resourceKey: 1, status: 1 },
        { unique: true, partialFilterExpression: { status: "pending" } },
      ),
    ]);
  }

  private fromDocument(document: MongoRecord): ContentItem {
    const { _id: _ignored, ...item } = document;
    return item as unknown as ContentItem;
  }

  async list(status?: ContentStatus): Promise<ContentItem[]> {
    const documents = await this.collection
      .find(status ? { status } : {})
      .sort({ updatedAt: -1 })
      .toArray();
    return documents.map((document) => this.fromDocument(document));
  }

  async listPublicationEventCandidates(afterId: string | undefined, limit: number): Promise<ContentItem[]> {
    const documents = await this.collection
      .aggregate<MongoRecord>([
        {
          $match: {
            "publicationEvents.name": "publication.ready_for_review",
            ...(afterId ? { _id: { $gt: afterId } } : {}),
          },
        },
        { $sort: { _id: 1 } },
        { $limit: limit },
        {
          $project: {
            _id: 1,
            id: 1,
            status: 1,
            title: 1,
            summary: 1,
            instagramCopy: 1,
            channels: 1,
            tags: 1,
            source: 1,
            socialTemplateId: 1,
            socialTemplateVersion: 1,
            socialTemplateData: 1,
            socialRenderedAt: 1,
            visualSource: 1,
            requiresRealPhoto: 1,
            assets: {
              $map: {
                input: "$assets",
                as: "asset",
                in: {
                  url: "$$asset.url",
                  mediaType: "$$asset.mediaType",
                  altText: "$$asset.altText",
                  credit: "$$asset.credit",
                  photoRights: "$$asset.photoRights",
                },
              },
            },
            publicationEvents: 1,
            updatedAt: 1,
          },
        },
      ])
      .toArray();
    return documents.map((document) => this.fromDocument(document));
  }

  async get(id: string): Promise<ContentItem | undefined> {
    const document = await this.collection.findOne({ _id: id });
    return document ? this.fromDocument(document) : undefined;
  }

  async findByIdempotencyKey(key: string): Promise<ContentItem | undefined> {
    const document = await this.collection.findOne({ idempotencyKey: key });
    return document ? this.fromDocument(document) : undefined;
  }

  async create(input: ContentInput): Promise<ContentItem> {
    if (input.idempotencyKey) {
      const existing = await this.findByIdempotencyKey(input.idempotencyKey);
      if (existing) return existing;
    }
    const { idempotencyKey, ...inputWithoutIdempotencyKey } = input;
    const now = timestamps();
    const item: ContentItem = {
      ...inputWithoutIdempotencyKey,
      ...(idempotencyKey ? { idempotencyKey } : {}),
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
    try {
      await this.collection.insertOne({ _id: item.id, ...item });
    } catch (error) {
      if (idempotencyKey && (error as { code?: number }).code === 11000) {
        const existing = await this.findByIdempotencyKey(idempotencyKey);
        if (existing) return existing;
      }
      throw error;
    }
    return item;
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
          | "editorialAiReview"
        >
      >,
  ): Promise<ContentItem | undefined> {
    const current = await this.get(id);
    if (!current) return undefined;
    const values = cleanPatch({
      ...patch,
      ...(patch.title ? { slug: slugify(patch.title) } : {}),
      updatedAt: timestamps(),
    });
    const event = publicationReadyEventFor({ ...current, ...values, id: current.id } as ContentItem);
    await this.collection.updateOne({ _id: id }, {
      $set: values,
      ...(event ? { $addToSet: { publicationEvents: event } } : {}),
    } as never);
    return this.get(id);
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
    const values = cleanPatch({
      ...patch,
      ...(patch.title ? { slug: slugify(patch.title) } : {}),
      updatedAt: timestamps(),
    });
    const result = await this.collection.updateOne(
      { _id: id, status: expectedStatus, ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}) },
      {
        $set: values,
        ...(Object.hasOwn(patch, "editorialAiReview") && patch.editorialAiReview === undefined
          ? { $unset: { editorialAiReview: "" } }
          : {}),
      },
    );
    return result.matchedCount === 1 ? this.get(id) : undefined;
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
    const current = await this.get(input.id);
    if (!current) return { status: "stale" };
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
    const editorialAiReview = {
      decision: input.decision,
      revision: input.expectedRevision,
      reason: input.reason,
      reviewerId: input.reviewerId,
      idempotencyKey: input.idempotencyKey,
      reviewedAt: input.reviewedAt,
    };
    const values = {
      ...(input.decision === "accepted" ? { status: "approved" } : {}),
      editorialAiReview,
      updatedAt: input.reviewedAt,
    };
    const revisionSnapshot = {
      title: current.title,
      summary: current.summary,
      instagramCopy: current.instagramCopy,
      tags: current.tags,
      source: current.source,
      assets: current.assets,
      socialTemplateId: current.socialTemplateId ?? { $exists: false },
      socialTemplateVersion: current.socialTemplateVersion ?? { $exists: false },
      socialTemplateData: current.socialTemplateData ?? { $exists: false },
      visualSource: current.visualSource ?? { $exists: false },
      requiresRealPhoto: current.requiresRealPhoto ?? { $exists: false },
    };
    const laneKeys = input.dailyStoryLaneKeys?.length ? input.dailyStoryLaneKeys : [undefined];
    for (const editorialLaneKey of laneKeys) {
      try {
        const result = await this.collection.updateOne(
          { _id: input.id, status: "draft", ...revisionSnapshot },
          { $set: { ...values, ...(editorialLaneKey ? { editorialLaneKey } : {}) } },
        );
        if (result.matchedCount !== 1) return { status: "stale" };
        const item = await this.get(input.id);
        return item ? { status: "recorded", item } : { status: "stale" };
      } catch (error) {
        if (!editorialLaneKey || (error as { code?: number }).code !== 11000) throw error;
      }
    }
    return input.dailyStoryLaneKeys?.length ? { status: "conflict" } : { status: "stale" };
  }

  async claimInstagramRemoval(id: string, attemptId: string, staleBefore: string): Promise<boolean> {
    const result = await this.collection.updateOne(
      {
        _id: id,
        status: "published",
        "instagramRemoval.status": { $nin: ["owner_reported", "removed"] },
        $or: [
          { instagramRemovalAttempt: { $exists: false } },
          { instagramRemovalAttempt: null },
          { "instagramRemovalAttempt.startedAt": { $lt: staleBefore } },
        ],
      },
      { $set: { instagramRemovalAttempt: { attemptId, startedAt: timestamps() }, updatedAt: timestamps() } },
    );
    return result.modifiedCount === 1;
  }

  async releaseInstagramRemoval(id: string, attemptId: string): Promise<void> {
    await this.collection.updateOne(
      { _id: id, "instagramRemovalAttempt.attemptId": attemptId },
      { $set: { instagramRemovalAttempt: null, updatedAt: timestamps() } },
    );
  }

  async recordInstagramMetrics(
    id: string,
    observation: import("../../domain/content/types.js").InstagramMetricObservation,
  ): Promise<boolean> {
    // Append and update the latest value atomically, including out-of-order refreshes.
    const result = await this.collection.updateOne(
      {
        _id: id,
        "remoteIds.instagram": observation.mediaId,
        "instagramMetricObservations.metrics.fetchedAt": { $ne: observation.metrics.fetchedAt },
      },
      [
        {
          $set: {
            instagramMetrics: {
              $cond: [
                {
                  $gte: [{ $literal: observation.metrics.fetchedAt }, { $ifNull: ["$instagramMetrics.fetchedAt", ""] }],
                },
                { $literal: observation.metrics },
                "$instagramMetrics",
              ],
            },
            instagramMetricObservations: {
              $slice: [
                { $concatArrays: [{ $ifNull: ["$instagramMetricObservations", []] }, { $literal: [observation] }] },
                -48,
              ],
            },
          },
        },
      ] as never,
    );
    return result.matchedCount === 1;
  }

  async recordInstagramAccount(
    observation: import("../../domain/content/types.js").InstagramAccountObservation,
  ): Promise<void> {
    const key = observation.accountId + ":" + observation.fetchedAt.slice(0, 13);
    try {
      await this.instagramAccountObservations.updateOne({ _id: key }, { $setOnInsert: observation }, { upsert: true });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    const cutoff = new Date(Date.parse(observation.fetchedAt) - 35 * 86_400_000).toISOString();
    await this.instagramAccountObservations.deleteMany({ fetchedAt: { $lt: cutoff } });
  }

  async instagramAccounts(): Promise<import("../../domain/content/types.js").InstagramAccountObservation[]> {
    const documents = await this.instagramAccountObservations.find().sort({ fetchedAt: 1 }).toArray();
    return documents.map(
      ({ _id: _ignored, ...entry }) => entry as import("../../domain/content/types.js").InstagramAccountObservation,
    );
  }

  async remove(id: string): Promise<boolean> {
    return (await this.collection.deleteOne({ _id: id })).deletedCount === 1;
  }

  async claimInstagramDailyQuota(day: string, id: string): Promise<boolean> {
    const occupant = regularFeedOccupant(await this.list(), day);
    if (occupant && occupant.id !== id) return false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const quota = await this.instagramDailyQuotas.findOne({ _id: day });
      if (quota) {
        if (quota.ownerId === id) return true;
        const owner = await this.get(String(quota.ownerId));
        if (
          owner &&
          (owner.status === "publishing" ||
            owner.instagramPublicationState === "attempting" ||
            owner.instagramPublicationState === "uncertain" ||
            regularFeedDay(owner) === day)
        )
          return false;
        await this.instagramDailyQuotas.deleteOne({ _id: day, ownerId: quota.ownerId });
        continue;
      }
      try {
        await this.instagramDailyQuotas.insertOne({ _id: day, ownerId: id });
        return true;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
    return false;
  }

  async releaseInstagramDailyQuota(day: string, id: string): Promise<void> {
    await this.instagramDailyQuotas.deleteOne({ _id: day, ownerId: id });
  }

  async claimInstagramDailyExtraQuota(day: string, id: string, scheduledAt: string): Promise<boolean> {
    const key = `${day}:extra`;
    try {
      await this.instagramDailyQuotas.insertOne({ _id: key, ownerId: id, scheduledAt, kind: "editorial_extra" });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const current = await this.instagramDailyQuotas.findOne({ _id: key });
      return current?.ownerId === id && current?.scheduledAt === scheduledAt;
    }
  }

  async releaseInstagramDailyExtraQuota(day: string, id: string): Promise<void> {
    await this.instagramDailyQuotas.deleteOne({ _id: `${day}:extra`, ownerId: id, kind: "editorial_extra" });
  }

  async claimForPublishing(id: string, extraReason?: string): Promise<ContentItem | undefined> {
    const result = await this.collection.findOneAndUpdate(
      {
        _id: id,
        status: { $in: ["approved", "scheduled", "failed"] },
        $or: [{ instagramPublicationState: null }, { instagramPublicationState: { $exists: false } }],
      },
      {
        $set: {
          status: "publishing",
          updatedAt: timestamps(),
          ...(extraReason ? { instagramDailyExtraReason: extraReason } : {}),
        },
        $setOnInsert: { attempts: 0 },
      },
      { returnDocument: "after" },
    );
    return result ? this.fromDocument(result) : undefined;
  }

  async markInstagramPublishAttempt(id: string): Promise<boolean> {
    const result = await this.collection.updateOne(
      {
        _id: id,
        status: "publishing",
        $or: [{ instagramPublicationState: null }, { instagramPublicationState: { $exists: false } }],
      },
      { $set: { instagramPublicationState: "attempting", updatedAt: timestamps() } },
    );
    return result.modifiedCount === 1;
  }

  async recordInstagramPublishSuccess(id: string, mediaId: string): Promise<void> {
    const result = await this.collection.updateOne(
      { _id: id },
      {
        $set: {
          instagramPublicationState: "published",
          "remoteIds.instagram": mediaId,
          publishedMediaId: mediaId,
          updatedAt: timestamps(),
        },
      },
    );
    if (result.matchedCount !== 1) throw new Error("Contenido no encontrado al guardar la publicación de Instagram");
  }

  async beginInstagramRepost(
    key: string,
    resourceKey: string,
    requestHash: string,
  ): Promise<IdempotentOperationResult> {
    try {
      await this.instagramRepostOperations.insertOne({
        _id: key,
        resourceKey,
        requestHash,
        status: "pending",
        createdAt: timestamps(),
      });
      return { status: "started" };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const existing = await this.instagramRepostOperations.findOne({ _id: key });
      if (existing) {
        if (existing.requestHash !== requestHash) return { status: "conflict" };
        if (existing.status === "completed") return { status: "completed", result: existing.result };
      }
      return { status: "pending" };
    }
  }

  async completeInstagramRepost(key: string, result: unknown): Promise<void> {
    const updated = await this.instagramRepostOperations.updateOne(
      { _id: key, status: "pending" },
      { $set: { status: "completed", result, updatedAt: timestamps() } },
    );
    if (updated.matchedCount !== 1) throw new Error("Operación idempotente no encontrada");
  }

  async incrementViews(id: string): Promise<ContentItem | undefined> {
    const result = await this.collection.findOneAndUpdate(
      { _id: id },
      { $inc: { viewCount: 1 }, $set: { updatedAt: timestamps() } } as never,
      { returnDocument: "after" },
    );
    return result ? this.fromDocument(result) : undefined;
  }
}

export class MongoPressStore implements PressRepository {
  constructor(private readonly db: Db) {}

  private collection<T extends MongoRecord>(name: string): Collection<T> {
    return this.db.collection<T>(name);
  }
  private async one<T extends MongoRecord>(name: string, id: string): Promise<T | undefined> {
    const result = await this.collection<T>(name).findOne({ _id: id } as never);
    return result ? (result as T) : undefined;
  }
  private withoutId<T extends MongoRecord>(document: T): Omit<T, "_id"> {
    const { _id: _ignored, ...value } = document;
    return value;
  }

  async init() {
    await Promise.all([
      this.collection<MongoRecord>("press_events").createIndex({
        status: 1,
        startsAt: 1,
      }),
      this.collection<MongoRecord>("press_events").createIndex({
        artist: 1,
        city: 1,
      }),
      this.collection<MongoRecord>("press_contacts").createIndex({
        type: 1,
        organization: 1,
      }),
      this.collection<MongoRecord>("press_accreditations").createIndex({
        status: 1,
        followUpAt: 1,
      }),
      this.collection<MongoRecord>("press_accreditations").createIndex({
        eventId: 1,
        contactId: 1,
      }),
      this.collection<MongoRecord>("press_coverages").createIndex({
        eventId: 1,
        publishedAt: -1,
      }),
      this.collection<MongoRecord>("press_replacement_searches").createIndex({ status: 1, startsAt: 1 }),
      this.collection<MongoRecord>("press_replacement_applications").createIndex({ searchId: 1, status: 1 }),
    ]);
  }

  async snapshot(): Promise<PressDatabase> {
    const [events, contacts, accreditations, coverages, replacementSearches, replacementApplications, mediaKit] =
      await Promise.all([
        this.collection<MongoRecord>("press_events").find().sort({ updatedAt: -1 }).toArray(),
        this.collection<MongoRecord>("press_contacts").find().sort({ updatedAt: -1 }).toArray(),
        this.collection<MongoRecord>("press_accreditations").find().sort({ updatedAt: -1 }).toArray(),
        this.collection<MongoRecord>("press_coverages").find().sort({ publishedAt: -1 }).toArray(),
        this.collection<MongoRecord>("press_replacement_searches").find().sort({ updatedAt: -1 }).toArray(),
        this.collection<MongoRecord>("press_replacement_applications").find().sort({ updatedAt: -1 }).toArray(),
        this.one<MongoRecord>("press_settings", "mediaKit"),
      ]);
    return {
      events: events.map((item) => this.withoutId(item) as unknown as EventItem),
      contacts: contacts.map((item) => this.withoutId(item) as unknown as ContactItem),
      accreditations: accreditations.map((item) => this.withoutId(item) as unknown as Accreditation),
      coverages: coverages.map((item) => this.withoutId(item) as unknown as Coverage),
      replacementSearches: replacementSearches.map((item) => this.withoutId(item) as unknown as ReplacementSearch),
      replacementApplications: replacementApplications.map(
        (item) => this.withoutId(item) as unknown as ReplacementApplication,
      ),
      mediaKit: mediaKit ? (this.withoutId(mediaKit) as unknown as MediaKit) : emptyMediaKit(),
    };
  }

  async createEvent(input: EventInput): Promise<EventItem> {
    return this.create("press_events", input);
  }
  async updateEvent(id: string, patch: Partial<EventInput>): Promise<EventItem | undefined> {
    return this.update("press_events", id, patch);
  }
  async createContact(input: ContactInput): Promise<ContactItem> {
    return this.create("press_contacts", input);
  }
  async updateContact(id: string, patch: Partial<ContactInput>): Promise<ContactItem | undefined> {
    return this.update("press_contacts", id, patch);
  }
  async createAccreditation(input: AccreditationInput): Promise<Accreditation> {
    return this.create("press_accreditations", input);
  }
  async updateAccreditation(id: string, patch: Partial<AccreditationInput>): Promise<Accreditation | undefined> {
    return this.update("press_accreditations", id, patch);
  }
  async createCoverage(input: CoverageInput): Promise<Coverage> {
    return this.create("press_coverages", input);
  }
  async updateCoverage(id: string, patch: Partial<CoverageInput>): Promise<Coverage | undefined> {
    return this.update("press_coverages", id, patch);
  }
  async createReplacementSearch(input: ReplacementSearchInput): Promise<ReplacementSearch> {
    return this.create("press_replacement_searches", input);
  }
  async updateReplacementSearch(
    id: string,
    patch: Partial<ReplacementSearchInput>,
  ): Promise<ReplacementSearch | undefined> {
    return this.update("press_replacement_searches", id, patch);
  }
  async createReplacementApplication(input: ReplacementApplicationInput): Promise<ReplacementApplication> {
    return this.create("press_replacement_applications", input);
  }
  async updateReplacementApplication(
    id: string,
    patch: Partial<ReplacementApplicationInput>,
  ): Promise<ReplacementApplication | undefined> {
    return this.update("press_replacement_applications", id, patch);
  }

  private async create<T extends object>(
    collection: string,
    input: T,
  ): Promise<T & { id: string; createdAt: string; updatedAt: string }> {
    const item = {
      ...input,
      id: randomUUID(),
      createdAt: timestamps(),
      updatedAt: timestamps(),
    };
    await this.collection<MongoRecord>(collection).insertOne({
      _id: item.id,
      ...item,
    });
    return item;
  }

  private async update<T extends object>(
    collection: string,
    id: string,
    patch: Partial<T>,
  ): Promise<(T & { id: string; createdAt: string; updatedAt: string }) | undefined> {
    const values = cleanPatch({ ...patch, updatedAt: timestamps() });
    const result = await this.collection<MongoRecord>(collection).findOneAndUpdate(
      { _id: id },
      { $set: values },
      { returnDocument: "after" },
    );
    return result
      ? (this.withoutId(result) as unknown as T & {
          id: string;
          createdAt: string;
          updatedAt: string;
        })
      : undefined;
  }

  async updateMediaKit(patch: Partial<MediaKit>): Promise<MediaKit> {
    const collection = this.collection<MongoRecord>("press_settings");
    const result = await collection.findOneAndUpdate(
      { _id: "mediaKit" },
      { $set: cleanPatch(patch) },
      { upsert: true, returnDocument: "after" },
    );
    return {
      ...emptyMediaKit(),
      ...this.withoutId(result as MongoRecord),
    } as MediaKit;
  }

  async beginIdempotentOperation(key: string, requestHash: string): Promise<IdempotentOperationResult> {
    const operations = this.collection<MongoRecord>("press_idempotency_operations");
    try {
      await operations.insertOne({ _id: key, requestHash, status: "pending", createdAt: timestamps() });
      return { status: "started" };
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const existing = await operations.findOne({ _id: key });
      if (!existing || existing.requestHash !== requestHash) return { status: "conflict" };
      if (existing.status === "completed") return { status: "completed", result: existing.result };
      return { status: "pending" };
    }
  }

  async completeIdempotentOperation(key: string, result: unknown): Promise<void> {
    const updated = await this.collection<MongoRecord>("press_idempotency_operations").updateOne(
      { _id: key, status: "pending" },
      { $set: { status: "completed", result, updatedAt: timestamps() } },
    );
    if (updated.matchedCount !== 1) throw new Error("Operación idempotente no encontrada");
  }

  async remove(
    collection:
      "events" | "contacts" | "accreditations" | "coverages" | "replacementSearches" | "replacementApplications",
    id: string,
  ): Promise<boolean> {
    const names = {
      events: "press_events",
      contacts: "press_contacts",
      accreditations: "press_accreditations",
      coverages: "press_coverages",
      replacementSearches: "press_replacement_searches",
      replacementApplications: "press_replacement_applications",
    } as const;
    return (
      (
        await this.collection<MongoRecord>(names[collection]).deleteOne({
          _id: id,
        })
      ).deletedCount === 1
    );
  }
}

export class MongoPlatformStore implements PlatformRepository {
  constructor(private readonly db: Db) {}

  private collection<T extends MongoRecord>(name: string): Collection<T> {
    return this.db.collection<T>(name);
  }

  private withoutId<T extends MongoRecord>(document: T): Omit<T, "_id"> {
    const { _id: _ignored, ...value } = document;
    return value;
  }

  async init() {
    await Promise.all([
      this.collection<MongoRecord>("platform_photographers").createIndex({ status: 1, city: 1 }),
      this.collection<MongoRecord>("platform_coverage_requests").createIndex({ status: 1, eventId: 1 }),
      this.collection<MongoRecord>("platform_coverage_applications").createIndex({ requestId: 1, status: 1 }),
      this.collection<MongoRecord>("platform_transport_offers").createIndex({ eventId: 1, status: 1 }),
      this.collection<MongoRecord>("platform_transport_requests").createIndex({ eventId: 1, status: 1 }),
      this.collection<MongoRecord>("platform_insurance_requests").createIndex({ status: 1, createdAt: -1 }),
      this.collection<MongoRecord>("platform_forum_threads").createIndex({ eventId: 1, status: 1, createdAt: -1 }),
      this.collection<MongoRecord>("platform_forum_posts").createIndex({ threadId: 1, createdAt: 1 }),
      this.collection<MongoRecord>("platform_marketplace").createIndex({ active: 1, category: 1 }),
    ]);
  }

  async snapshot(): Promise<PlatformDatabase> {
    const database = emptyPlatformDatabase();
    const collectionNames = {
      photographers: "platform_photographers",
      coverageRequests: "platform_coverage_requests",
      coverageApplications: "platform_coverage_applications",
      transportOffers: "platform_transport_offers",
      transportRequests: "platform_transport_requests",
      insuranceRequests: "platform_insurance_requests",
      forumThreads: "platform_forum_threads",
      forumPosts: "platform_forum_posts",
      marketplaceListings: "platform_marketplace",
    } as const;
    await Promise.all(
      (Object.keys(collectionNames) as Array<keyof PlatformDatabase>).map(async (name) => {
        const documents = await this.collection<MongoRecord>(collectionNames[name])
          .find()
          .sort({ updatedAt: -1 })
          .toArray();
        (database[name] as unknown[]) = documents.map((document) => this.withoutId(document));
      }),
    );
    return database;
  }

  private async create<T extends object>(collection: string, input: T) {
    const now = timestamps();
    const item = { ...input, id: randomUUID(), createdAt: now, updatedAt: now };
    await this.collection<MongoRecord>(collection).insertOne({ _id: item.id, ...item });
    return item;
  }

  private async update<T extends object>(collection: string, id: string, patch: Partial<T>) {
    const result = await this.collection<MongoRecord>(collection).findOneAndUpdate(
      { _id: id },
      { $set: cleanPatch({ ...patch, updatedAt: timestamps() }) },
      { returnDocument: "after" },
    );
    return result
      ? (this.withoutId(result) as unknown as T & { id: string; createdAt: string; updatedAt: string })
      : undefined;
  }

  createPhotographer(input: PhotographerProfileInput): Promise<PhotographerProfile> {
    return this.create("platform_photographers", input);
  }
  updatePhotographer(id: string, patch: Partial<PhotographerProfileInput>) {
    return this.update<PhotographerProfileInput>("platform_photographers", id, patch);
  }
  createCoverageRequest(input: CoverageRequestInput): Promise<CoverageRequest> {
    return this.create("platform_coverage_requests", input);
  }
  updateCoverageRequest(id: string, patch: Partial<CoverageRequestInput>) {
    return this.update<CoverageRequestInput>("platform_coverage_requests", id, patch);
  }
  createCoverageApplication(input: CoverageApplicationInput): Promise<CoverageApplication> {
    return this.create("platform_coverage_applications", input);
  }
  updateCoverageApplication(id: string, patch: Partial<CoverageApplicationInput>) {
    return this.update<CoverageApplicationInput>("platform_coverage_applications", id, patch);
  }
  createTransportOffer(input: TransportOfferInput): Promise<TransportOffer> {
    return this.create("platform_transport_offers", input);
  }
  updateTransportOffer(id: string, patch: Partial<TransportOfferInput>) {
    return this.update<TransportOfferInput>("platform_transport_offers", id, patch);
  }
  createTransportRequest(input: TransportRequestInput): Promise<TransportRequest> {
    return this.create("platform_transport_requests", input);
  }
  updateTransportRequest(id: string, patch: Partial<TransportRequestInput>) {
    return this.update<TransportRequestInput>("platform_transport_requests", id, patch);
  }
  createInsuranceRequest(input: InsuranceRequestInput): Promise<InsuranceRequest> {
    return this.create("platform_insurance_requests", input);
  }
  updateInsuranceRequest(id: string, patch: Partial<InsuranceRequestInput>) {
    return this.update<InsuranceRequestInput>("platform_insurance_requests", id, patch);
  }
  createForumThread(input: ForumThreadInput): Promise<ForumThread> {
    return this.create("platform_forum_threads", input);
  }
  updateForumThread(id: string, patch: Partial<ForumThreadInput>) {
    return this.update<ForumThreadInput>("platform_forum_threads", id, patch);
  }
  createForumPost(input: ForumPostInput): Promise<ForumPost> {
    return this.create("platform_forum_posts", input);
  }
  updateForumPost(id: string, patch: Partial<ForumPostInput>) {
    return this.update<ForumPostInput>("platform_forum_posts", id, patch);
  }
  createMarketplaceListing(input: MarketplaceListingInput): Promise<MarketplaceListing> {
    return this.create("platform_marketplace", input);
  }
  updateMarketplaceListing(id: string, patch: Partial<MarketplaceListingInput>) {
    return this.update<MarketplaceListingInput>("platform_marketplace", id, patch);
  }
}

export class MongoUserDirectory implements UserDirectory {
  constructor(
    private readonly collection: Collection<MongoRecord>,
    private readonly revokedSessions: Collection<MongoRecord>,
    private readonly authSessions: Collection<MongoRecord>,
    private readonly rateLimits: Collection<MongoRecord>,
  ) {}
  async init() {
    await Promise.all([
      this.collection.createIndex({ active: 1, roles: 1 }),
      this.collection.createIndex({ username: 1 }, { unique: true, sparse: true }),
      this.collection.createIndex({ email: 1 }, { unique: true, sparse: true }),
      this.revokedSessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.authSessions.createIndex({ expiresAtAt: 1 }, { expireAfterSeconds: 0 }),
      this.authSessions.createIndex({ refreshTokenHash: 1 }, { unique: true }),
      this.authSessions.createIndex({ usedRefreshTokenHashes: 1 }),
      this.authSessions.createIndex({ userId: 1, expiresAtAt: 1 }),
      this.rateLimits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }

  async createAuthSession(session: AuthSession): Promise<void> {
    await this.authSessions.insertOne({
      _id: session.id,
      ...session,
      expiresAtAt: new Date(session.expiresAt),
    });
  }

  async getAuthSession(sessionId: string): Promise<AuthSession | undefined> {
    const document = await this.authSessions.findOne({
      _id: sessionId,
      expiresAtAt: { $gt: new Date() },
      revokedAt: { $exists: false },
    });
    if (!document) return undefined;
    const { _id: _ignored, expiresAtAt: _expiresAtAt, ...value } = document;
    return { ...value, id: String(_ignored) } as unknown as AuthSession;
  }

  async rotateAuthSession(
    refreshTokenHash: string,
    nextRefreshTokenHash: string,
    now: Date,
    replayGraceMs: number,
  ): Promise<RefreshRotationResult> {
    const current = await this.authSessions.findOneAndUpdate(
      {
        refreshTokenHash,
        expiresAtAt: { $gt: now },
        revokedAt: { $exists: false },
      },
      {
        $set: {
          refreshTokenHash: nextRefreshTokenHash,
          lastRefreshedAt: now.toISOString(),
          rotatedAt: now.toISOString(),
        },
        $addToSet: { usedRefreshTokenHashes: refreshTokenHash },
      } as never,
      { returnDocument: "after" },
    );
    if (current) {
      const { _id: id, expiresAtAt: _expiresAtAt, ...value } = current;
      return { status: "rotated", session: { ...value, id: String(id) } as unknown as AuthSession };
    }

    const previous = await this.authSessions.findOne({
      usedRefreshTokenHashes: refreshTokenHash,
      expiresAtAt: { $gt: now },
      revokedAt: { $exists: false },
    });
    if (!previous) return { status: "invalid" };
    const rotatedAt = new Date(String(previous.rotatedAt ?? "")).getTime();
    const { _id: id, expiresAtAt: _expiresAtAt, ...value } = previous;
    const session = { ...value, id: String(id) } as unknown as AuthSession;
    if (Number.isFinite(rotatedAt) && now.getTime() - rotatedAt <= replayGraceMs)
      return { status: "recent-replay", session };

    const revoked = await this.authSessions.updateOne(
      {
        _id: id,
        usedRefreshTokenHashes: refreshTokenHash,
        rotatedAt: previous.rotatedAt,
        revokedAt: { $exists: false },
      },
      { $set: { revokedAt: now.toISOString() } },
    );
    return revoked.modifiedCount
      ? { status: "replayed", session: { ...session, revokedAt: now.toISOString() } }
      : { status: "invalid" };
  }

  async revokeAuthSession(userId: string, sessionId: string, now: Date): Promise<boolean> {
    const result = await this.authSessions.updateOne(
      { _id: sessionId, userId, revokedAt: { $exists: false } },
      { $set: { revokedAt: now.toISOString() } },
    );
    return result.matchedCount > 0;
  }

  async listAuthSessions(userId: string, now: Date): Promise<AuthSession[]> {
    const documents = await this.authSessions
      .find({ userId, expiresAtAt: { $gt: now }, revokedAt: { $exists: false } })
      .sort({ lastRefreshedAt: -1 })
      .limit(50)
      .toArray();
    return documents.map((document) => {
      const { _id: id, expiresAtAt: _expiresAtAt, ...value } = document;
      return { ...value, id: String(id) } as unknown as AuthSession;
    });
  }

  async consumeRateLimit(
    bucket: string,
    limit: number,
    windowMs: number,
    now: Date,
  ): Promise<{ allowed: boolean; retryAfterSeconds: number; remaining: number }> {
    const bucketId = createHash("sha256").update(bucket).digest("hex");
    const windowStart = Math.floor(now.getTime() / windowMs) * windowMs;
    const id = `${bucketId}:${windowStart}`;
    const resetAt = windowStart + windowMs;
    let document: MongoRecord | null;
    try {
      document = await this.rateLimits.findOneAndUpdate(
        { _id: id },
        {
          $inc: { count: 1 },
          $setOnInsert: { expiresAt: new Date(resetAt + windowMs), windowStart: new Date(windowStart) },
        } as never,
        { returnDocument: "after", upsert: true },
      );
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      document = await this.rateLimits.findOneAndUpdate({ _id: id }, { $inc: { count: 1 } } as never, {
        returnDocument: "after",
      });
    }
    const count = Number(document?.count ?? 0);
    return {
      allowed: count <= limit,
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now.getTime()) / 1000)),
      remaining: Math.max(0, limit - count),
    };
  }
  async isSessionRevoked(userId: string, jti: string): Promise<boolean> {
    return Boolean(
      await this.revokedSessions.findOne({
        _id: `${userId}:${jti}`,
        userId,
        jti,
        expiresAt: { $gt: new Date() },
      } as never),
    );
  }
  async revokeSession(userId: string, jti: string, expiresAt: Date): Promise<void> {
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) return;
    await this.revokedSessions.updateOne(
      { _id: `${userId}:${jti}` },
      { $setOnInsert: { userId, jti, expiresAt, createdAt: timestamps() } },
      { upsert: true },
    );
  }
  async findActiveUser(id: string): Promise<ActiveUser | undefined> {
    const user = await this.collection.findOne({
      _id: id,
      active: { $ne: false },
      roles: { $exists: true, $type: "array", $ne: [] },
      permissions: { $exists: true, $type: "array" },
    } as never);
    return user
      ? {
          id: String(user._id),
          roles: user.roles as ActiveUser["roles"],
          permissions: user.permissions as ActiveUser["permissions"],
          ...(user.workspaceAccess !== undefined
            ? { workspaceAccess: user.workspaceAccess as ActiveUser["workspaceAccess"] }
            : {}),
          active: user.active as boolean | undefined,
          sessionVersion: typeof user.sessionVersion === "number" ? user.sessionVersion : 0,
        }
      : undefined;
  }
  async findByIdentifier(identifier: string): Promise<(ActiveUser & { passwordHash?: string }) | undefined> {
    const user = await this.collection.findOne({
      $or: [{ _id: identifier }, { email: identifier.toLowerCase() }, { username: identifier.toLowerCase() }],
      active: { $ne: false },
      roles: { $exists: true, $type: "array", $ne: [] },
      permissions: { $exists: true, $type: "array" },
    } as never);
    return user
      ? {
          id: String(user._id),
          roles: user.roles as ActiveUser["roles"],
          permissions: user.permissions as ActiveUser["permissions"],
          ...(user.workspaceAccess !== undefined
            ? { workspaceAccess: user.workspaceAccess as ActiveUser["workspaceAccess"] }
            : {}),
          active: user.active as boolean | undefined,
          sessionVersion: typeof user.sessionVersion === "number" ? user.sessionVersion : 0,
          email: typeof user.email === "string" ? user.email : undefined,
          passwordHash: typeof user.passwordHash === "string" ? user.passwordHash : undefined,
        }
      : undefined;
  }
  private managed(document: MongoRecord): ManagedUser {
    const access = document.workspaceAccess as ActiveUser["workspaceAccess"];
    const membership = access?.[workspaceId()];
    return {
      id: String(document._id),
      username: typeof document.username === "string" ? document.username : undefined,
      email: typeof document.email === "string" ? document.email : undefined,
      roles: membership?.roles ?? (Array.isArray(document.roles) ? (document.roles as ManagedUser["roles"]) : []),
      permissions:
        membership?.permissions ??
        (Array.isArray(document.permissions) ? (document.permissions as ManagedUser["permissions"]) : []),
      active: document.active !== false && membership?.active !== false,
      createdAt: typeof document.createdAt === "string" ? document.createdAt : undefined,
      updatedAt: typeof document.updatedAt === "string" ? document.updatedAt : undefined,
      lastLoginAt: typeof document.lastLoginAt === "string" ? document.lastLoginAt : undefined,
    };
  }
  async listUsers(): Promise<ManagedUser[]> {
    const users = await this.collection
      .find({ roles: { $exists: true, $type: "array", $ne: [] } } as never)
      .sort({ active: -1, updatedAt: -1, createdAt: -1 })
      .toArray();
    return users
      .filter((user) => {
        const access = user.workspaceAccess as ActiveUser["workspaceAccess"];
        return access === undefined ? workspaceId() === "afterstage" : Object.hasOwn(access ?? {}, workspaceId());
      })
      .map((user) => this.managed(user));
  }
  async createUser(input: ManagedUserInput): Promise<ManagedUser> {
    const now = timestamps();
    await this.collection.insertOne({
      _id: input.id,
      username: input.username,
      email: input.email,
      passwordHash: input.passwordHash,
      roles: input.roles,
      permissions: input.permissions,
      active: input.active,
      ...(workspaceId() !== "afterstage"
        ? {
            workspaceAccess: {
              [workspaceId()]: { roles: input.roles, permissions: input.permissions, active: input.active },
            },
          }
        : {}),
      createdAt: now,
      updatedAt: now,
    });
    const created = await this.collection.findOne({ _id: input.id });
    if (!created) throw new Error("No se pudo crear el usuario");
    return this.managed(created);
  }
  async updateUser(
    id: string,
    patch: Partial<Omit<ManagedUserInput, "id" | "passwordHash">> & { passwordHash?: string },
  ): Promise<ManagedUser | undefined> {
    const current = await this.collection.findOne({ _id: id });
    if (!current) return undefined;
    const access = current.workspaceAccess as ActiveUser["workspaceAccess"];
    const workspace = workspaceId();
    if (access === undefined ? workspace !== "afterstage" : !Object.hasOwn(access ?? {}, workspace)) return undefined;
    const { roles, permissions, active, ...identity } = patch;
    // Shared account credentials and identity are managed outside a workspace.
    if (access && Object.keys(access).length > 1 && Object.keys(identity).length)
      throw new Error("No se puede modificar la identidad compartida desde un workspace");
    const values = cleanPatch({
      ...identity,
      ...(access
        ? {
            ...(roles !== undefined ? { [`workspaceAccess.${workspace}.roles`]: roles } : {}),
            ...(permissions !== undefined ? { [`workspaceAccess.${workspace}.permissions`]: permissions } : {}),
            ...(active !== undefined ? { [`workspaceAccess.${workspace}.active`]: active } : {}),
          }
        : { roles, permissions, active }),
      updatedAt: timestamps(),
    });
    await this.collection.updateOne(
      { _id: id },
      (patch.passwordHash ? { $set: values, $inc: { sessionVersion: 1 } } : { $set: values }) as never,
    );
    const updated = await this.collection.findOne({ _id: id });
    return updated ? this.managed(updated) : undefined;
  }
  async createCollaborator(email: string, passwordHash: string): Promise<ActiveUser> {
    const normalizedEmail = email.trim().toLowerCase();
    const user: ActiveUser = { id: randomUUID(), roles: ["community"], permissions: [], active: true };
    await this.collection.insertOne({
      _id: user.id,
      email: normalizedEmail,
      passwordHash,
      roles: user.roles,
      permissions: user.permissions,
      active: true,
      ...(workspaceId() !== "afterstage"
        ? { workspaceAccess: { [workspaceId()]: { roles: user.roles, permissions: user.permissions, active: true } } }
        : {}),
      createdAt: new Date().toISOString(),
    });
    return user;
  }

  async createPasswordReset(userId: string, tokenHash: string, expiresAt: string): Promise<void> {
    await this.collection.updateOne({ _id: userId, active: { $ne: false } } as never, {
      $set: { passwordResetTokenHash: tokenHash, passwordResetExpiresAt: expiresAt, updatedAt: timestamps() },
    });
  }

  async completePasswordReset(tokenHash: string, passwordHash: string): Promise<boolean> {
    const result = await this.collection.findOneAndUpdate(
      {
        passwordResetTokenHash: tokenHash,
        passwordResetExpiresAt: { $gt: timestamps() },
        active: { $ne: false },
      } as never,
      {
        $set: { passwordHash, updatedAt: timestamps() },
        $inc: { sessionVersion: 1 },
        $unset: { passwordResetTokenHash: "", passwordResetExpiresAt: "" },
      } as never,
      { returnDocument: "after", projection: { _id: 1 } },
    );
    return Boolean(result);
  }
}

export class MongoDirectoryStore implements DirectoryRepository {
  constructor(private readonly collection: Collection<MongoRecord>) {}
  async init() {
    await Promise.all([
      this.collection.createIndex({ name: 1, status: 1 }),
      this.collection.createIndex({ kind: 1, city: 1 }),
      this.collection.createIndex({ tags: 1 }),
      this.collection.createIndex({ latitude: 1, longitude: 1 }),
      this.collection.createIndex({ verificationStatus: 1, reliabilityScore: -1 }),
    ]);
  }
  private from(document: MongoRecord): DirectoryItem {
    const { _id: _ignored, ...item } = document;
    return item as unknown as DirectoryItem;
  }
  private normalize(item: DirectoryItem): DirectoryItem {
    return {
      verificationStatus: "unverified",
      reliabilityScore: 0,
      lastVerifiedAt: null,
      verifiedBy: null,
      verificationNotes: "",
      reliableVotes: 0,
      unreliableVotes: 0,
      ...(item as unknown as Record<string, unknown>),
    } as DirectoryItem;
  }
  async list() {
    return (await this.collection.find().sort({ updatedAt: -1 }).toArray()).map((item) =>
      this.normalize(this.from(item)),
    );
  }
  async get(id: string) {
    const item = await this.collection.findOne({ _id: id });
    return item ? this.normalize(this.from(item)) : undefined;
  }
  async create(input: DirectoryInput) {
    const now = new Date().toISOString();
    const item = { ...input, id: randomUUID(), createdAt: now, updatedAt: now };
    await this.collection.insertOne({ _id: item.id, ...item });
    return item;
  }
  async update(id: string, patch: DirectoryPatch) {
    const result = await this.collection.findOneAndUpdate(
      { _id: id },
      { $set: { ...patch, updatedAt: new Date().toISOString() } },
      { returnDocument: "after" },
    );
    return result ? this.from(result) : undefined;
  }
  async remove(id: string) {
    return (await this.collection.deleteOne({ _id: id })).deletedCount === 1;
  }

  async vote(id: string, vote: "reliable" | "needs_review") {
    const result = await this.collection.findOneAndUpdate(
      { _id: id },
      {
        $inc: {
          reliableVotes: vote === "reliable" ? 1 : 0,
          unreliableVotes: vote === "needs_review" ? 1 : 0,
        },
        $set: { updatedAt: new Date().toISOString() },
      } as never,
      { returnDocument: "after" },
    );
    return result ? this.normalize(this.from(result)) : undefined;
  }
}

export type MongoPersistence = {
  client: MongoClient;
  content: MongoContentStore;
  press: MongoPressStore;
  platform: MongoPlatformStore;
  users: MongoUserDirectory;
  directory: MongoDirectoryStore;
  monetization: MongoMonetizationStore;
  mcpOAuth: MongoMcpOAuthStore;
  mediaAssets: MongoMediaAssetStore;
  instagramConnections: MongoInstagramConnectionStore;
  editorialVoice: MongoEditorialVoiceStore;
  mail: MongoMailStore;
  socialTemplates: MongoSocialTemplateStore;
  socialSeries: MongoSocialSeriesStore;
  instagramTrustedCollaborators: MongoInstagramTrustedCollaboratorStore;
  aiNews: MongoAiNewsStore;
  editorialCatalog: MongoEditorialCatalogStore;
  bugReports: MongoBugReportStore;
};

export const createMongoPersistence = async (): Promise<MongoPersistence | undefined> => {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI es obligatorio: el backend no inicia sin MongoDB");
  // Small long-running editorial service: conservative pool and bounded waits avoid idle Atlas connections and hung requests.
  const workspace = workspaceId();
  const database = process.env.MONGODB_DB ?? "afterstage";
  if (workspace !== "afterstage" && (!/^[a-z0-9-]{1,40}$/.test(workspace) || database !== `afterstage_${workspace}`))
    throw new Error("Cada workspace requiere su propia base de datos afterstage_<workspace>");
  if (workspace === "afterstage" && database.startsWith("afterstage_"))
    throw new Error("La base de datos está reservada para otro workspace");
  const client = new MongoClient(uri, {
    maxPoolSize: 20,
    minPoolSize: 0,
    maxIdleTimeMS: 300_000,
    connectTimeoutMS: 30_000,
    serverSelectionTimeoutMS: 30_000,
    socketTimeoutMS: 30_000,
    waitQueueTimeoutMS: 30_000,
  });
  await client.connect();
  const db = client.db(database);
  const content = new MongoContentStore(
    db.collection<MongoRecord>("contents"),
    db.collection<MongoRecord>("content_instagram_repost_operations"),
    db.collection<MongoRecord>("instagram_account_observations"),
    db.collection<MongoRecord>("instagram_daily_quotas"),
  );
  const press = new MongoPressStore(db);
  const platform = new MongoPlatformStore(db);
  const users = new MongoUserDirectory(
    db.collection<MongoRecord>("users"),
    db.collection<MongoRecord>("auth_revoked_sessions"),
    db.collection<MongoRecord>("auth_sessions"),
    db.collection<MongoRecord>("auth_rate_limits"),
  );
  const directory = new MongoDirectoryStore(db.collection<MongoRecord>("directory"));
  const monetization = new MongoMonetizationStore(db.collection("monetization_promotions"));
  const mcpOAuth = new MongoMcpOAuthStore(db);
  const mediaAssets = new MongoMediaAssetStore(db);
  const instagramConnections = createInstagramConnectionStore(db);
  const editorialVoice = new MongoEditorialVoiceStore(db.collection("editorial_voices"));
  const mail = new MongoMailStore(db);
  const socialTemplates = new MongoSocialTemplateStore(
    db.collection<MongoRecord>("social_templates"),
    db.collection<SocialSettingsDoc>("social_settings"),
  );
  const socialSeries = new MongoSocialSeriesStore(db.collection<MongoRecord>("social_publication_series"));
  const instagramTrustedCollaborators = createInstagramTrustedCollaboratorStore(db);
  const aiNews = new MongoAiNewsStore(
    db.collection<MongoRecord>("ai_news_sources"),
    db.collection<MongoRecord>("ai_news_items"),
    db.collection<MongoRecord>("ai_news_weekly_automation"),
  );
  const editorialCatalogStore = new MongoEditorialCatalogStore(
    db.collection<MongoRecord>("editorial_catalog_feeds"),
    db.collection<MongoRecord>("editorial_candidate_radar"),
  );
  const bugReports = new MongoBugReportStore(db.collection("bug_reports"));
  await Promise.all([
    content.init(),
    press.init(),
    platform.init(),
    users.init(),
    directory.init(),
    monetization.init(),
    mcpOAuth.init(),
    mediaAssets.init(),
    instagramConnections.init(),
    editorialVoice.init(),
    mail.init(),
    socialTemplates.init(),
    socialSeries.init(),
    instagramTrustedCollaborators.init(),
    aiNews.init(),
    editorialCatalogStore.init(),
    bugReports.init(),
  ]);
  await instagramTrustedCollaborators.seedDefaultsOnce(["carlamagnolph", "fede.markoo.ph", "carrjmok"]);
  return {
    client,
    content,
    press,
    users,
    directory,
    monetization,
    mcpOAuth,
    instagramConnections,
    editorialVoice,
    mail,
    socialTemplates,
    socialSeries,
    instagramTrustedCollaborators,
    aiNews,
    editorialCatalog: editorialCatalogStore,
    bugReports,
    mediaAssets,
    platform,
  };
};

export const createManagers = async () => {
  const persistence = await createMongoPersistence();
  const media = persistence ? new MediaAssetService(persistence.mediaAssets, new MediaGatewayClient()) : undefined;
  return {
    persistence,
    manager: new ContentManager(
      persistence?.content,
      undefined,
      new MetaPublisher(undefined, persistence?.instagramConnections),
      undefined,
      undefined,
      media,
    ),
    press: new PressManager(persistence?.press),
    platform: new PlatformManager(persistence?.platform),
    users: persistence?.users,
    directory: new DirectoryManager(persistence?.directory),
    monetization: new MonetizationManager(persistence?.monetization),
    mcpOAuth: persistence?.mcpOAuth,
    media,
    socialTemplates: persistence?.socialTemplates,
    socialSeries: persistence?.socialSeries,
    instagramTrustedCollaborators: persistence?.instagramTrustedCollaborators,
    instagramConnections: persistence?.instagramConnections,
    editorialVoice: persistence?.editorialVoice,
    mail: persistence?.mail,
    aiNews: persistence ? new AiNewsManager(persistence.aiNews, undefined, persistence.socialTemplates) : undefined,
    editorialCatalog: persistence?.editorialCatalog,
    bugReports: persistence ? new BugReportManager(persistence.bugReports) : undefined,
  };
};
