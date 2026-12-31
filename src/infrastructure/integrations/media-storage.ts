import { randomUUID } from "node:crypto";
import type { ContentItem } from "../../domain/content/types.js";
import { S3CompatibleMediaClient } from "./s3-compatible-media.js";
import {
  MediaAssetConflictError,
  MediaAssetNotFoundError,
  MongoMediaAssetStore,
  type MediaReservation,
  type MediaAssetRecord,
  type MediaObjectMetadata,
} from "../persistence/mongo-media-assets.js";

export const MEDIA_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type MediaContentType = (typeof MEDIA_CONTENT_TYPES)[number];
export const MEDIA_MULTIPART_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/quicktime",
  "video/webm",
] as const;
export type MultipartMediaContentType = (typeof MEDIA_MULTIPART_CONTENT_TYPES)[number];

export type MediaUploadInput = {
  name: string;
  contentType: MediaContentType;
  size: number;
};

export type MediaUploadGrant = {
  assetId: string;
  uploadUrl: string;
  key: string;
  expiresAt: number;
};

export type MediaAssetResponse = {
  id: string;
  mediaAssetId: string;
  storage: "r2" | "s3";
  key: string;
  url: string;
  mediaType: "image" | "video";
  altText: string;
  credit: string;
};

export type MediaMultipartSession = {
  assetId: string;
  uploadId: string;
  key: string;
  grant: string;
  expiresAt: number;
  partSize: number;
  partCount: number;
  parts?: Array<{ partNumber: number; etag: string; size: number; sha256: string; uploadedAt: string }>;
  status?: string;
  reused?: boolean;
  uploadUrlTemplate?: string;
  partUploadMode?: "gateway" | "presigned";
};

export type MediaMultipartInput = {
  contentType: MultipartMediaContentType;
  size: number;
  idempotencyKey: string;
};

const extensionFor = (contentType: MediaContentType): string =>
  ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" })[contentType];

const monthKey = (date = new Date()): string => {
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${date.getUTCFullYear()}-${month}`;
};

const encodeKey = (key: string): string => key.split("/").map(encodeURIComponent).join("/");

export class MediaStorageUnavailableError extends Error {
  constructor(message = "El almacenamiento de medios no está configurado") {
    super(message);
    this.name = "MediaStorageUnavailableError";
  }
}

export class MediaScannerUnavailableError extends Error {
  constructor(message = "El escáner de medios no está configurado o no está disponible") {
    super(message);
    this.name = "MediaScannerUnavailableError";
  }
}

export class MediaMalwareDetectedError extends Error {
  constructor() {
    super("El archivo fue rechazado por el escáner de seguridad");
    this.name = "MediaMalwareDetectedError";
  }
}

export class MediaGatewayClient {
  readonly providerType = "r2" as const;
  private readonly baseUrl = (process.env.MEDIA_GATEWAY_URL ?? "").replace(/\/$/, "");
  private readonly token = process.env.MEDIA_GATEWAY_SERVICE_TOKEN ?? "";
  private readonly publicBaseUrl = (process.env.MEDIA_PUBLIC_BASE_URL ?? "").replace(/\/$/, "");

  get configured(): boolean {
    return Boolean(this.baseUrl && this.token && this.publicBaseUrl);
  }

  private ensureConfigured() {
    if (!this.configured) throw new MediaStorageUnavailableError();
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
    this.ensureConfigured();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return fetch(`${this.baseUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  }

  async createGrant(input: {
    key: string;
    contentType: MediaContentType;
    size: number;
    quota: {
      reservationId: string;
      totalBytesAfterReservation: number;
      monthlyBytesAfterReservation: number;
    };
  }): Promise<{ uploadUrl: string; key: string; expiresAt: number }> {
    const response = await this.request("/v1/upload-grants", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(String(data.error ?? `El gateway rechazó el grant (${response.status})`));
    if (typeof data.uploadUrl !== "string" || typeof data.key !== "string" || typeof data.expiresAt !== "number") {
      throw new Error("El gateway devolvió un grant incompleto");
    }
    return { uploadUrl: data.uploadUrl, key: data.key, expiresAt: data.expiresAt };
  }

  async createMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    contentType: MultipartMediaContentType;
    size: number;
    quota: { reservationId: string; totalBytesAfterReservation: number; monthlyBytesAfterReservation: number };
  }): Promise<MediaMultipartSession> {
    const response = await this.request("/v1/multipart/init", { method: "POST", body: JSON.stringify(input) });
    return this.readMultipartResponse(response, input.assetId);
  }

  async renewMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    uploadId: string;
  }): Promise<MediaMultipartSession> {
    const response = await this.request("/v1/multipart/renew", { method: "POST", body: JSON.stringify(input) });
    return this.readMultipartResponse(response, input.assetId);
  }

  private async readMultipartResponse(response: Response, assetId: string): Promise<MediaMultipartSession> {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(String(data.error ?? `El gateway rechazó el multipart (${response.status})`));
    if (
      typeof data.uploadId !== "string" ||
      typeof data.key !== "string" ||
      typeof data.grant !== "string" ||
      typeof data.expiresAt !== "number" ||
      typeof data.partSize !== "number" ||
      typeof data.partCount !== "number"
    ) {
      throw new Error("El gateway devolvió una sesión multipart incompleta");
    }
    return {
      assetId,
      uploadId: data.uploadId,
      key: data.key,
      grant: data.grant,
      expiresAt: data.expiresAt,
      partSize: data.partSize,
      partCount: data.partCount,
      reused: data.resumed === true,
      uploadUrlTemplate: `${this.baseUrl}/v1/multipart/${encodeURIComponent(data.grant)}/parts/{partNumber}`,
      partUploadMode: "gateway",
    };
  }

  async listMultipart(grant: string): Promise<{ status: string; parts: MediaMultipartSession["parts"] }> {
    const response = await this.request(`/v1/multipart/${encodeURIComponent(grant)}`, { method: "GET" });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof data.status !== "string" || !Array.isArray(data.parts))
      throw new Error(String(data.error ?? "No se pudo consultar la sesión multipart"));
    return { status: data.status, parts: data.parts as MediaMultipartSession["parts"] };
  }

  async completeMultipart(grant: string): Promise<{ key: string; size: number; status: string }> {
    const response = await this.request(`/v1/multipart/${encodeURIComponent(grant)}`, { method: "POST" });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (
      !response.ok ||
      typeof data.key !== "string" ||
      typeof data.status !== "string" ||
      typeof data.size !== "number"
    ) {
      throw new Error(String(data.error ?? `No se pudo completar multipart (${response.status})`));
    }
    return { key: data.key, size: data.size, status: data.status };
  }

  async abortMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    uploadId: string;
  }): Promise<void> {
    const response = await this.request("/v1/multipart/abort", { method: "POST", body: JSON.stringify(input) });
    if (!response.ok) throw new Error(`No se pudo abortar el multipart (${response.status})`);
  }

  async readQuarantine(ownerId: string, assetId: string, timeoutMs = 10 * 60_000): Promise<Response> {
    return this.request(
      `/v1/quarantine/${encodeURIComponent(ownerId)}/${encodeURIComponent(assetId)}`,
      { method: "GET" },
      timeoutMs,
    );
  }

  async promoteQuarantine(ownerId: string, assetId: string, contentId: string): Promise<{ key: string }> {
    const response = await this.request(
      `/v1/quarantine/${encodeURIComponent(ownerId)}/${encodeURIComponent(assetId)}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ contentId, scanResult: "clean" }),
      },
    );
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof data.key !== "string")
      throw new Error(String(data.error ?? `No se pudo promover el medio (${response.status})`));
    return { key: data.key };
  }

  async deleteQuarantine(input: { assetId: string; ownerId: string; contentId: string }): Promise<void> {
    const response = await this.request("/v1/quarantine/delete", { method: "POST", body: JSON.stringify(input) });
    if (!response.ok && response.status !== 404) throw new Error(`No se pudo eliminar cuarentena (${response.status})`);
  }

  async inspect(key: string): Promise<MediaObjectMetadata | null> {
    const response = await this.request(`/v1/media/${encodeKey(key)}`, { method: "HEAD" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`No se pudo verificar el medio (${response.status})`);
    return {
      key,
      size: Number(response.headers.get("content-length") ?? 0),
      contentType: response.headers.get("content-type") ?? "",
      etag: response.headers.get("etag") ?? "",
    };
  }

  async remove(key: string): Promise<void> {
    const response = await this.request(`/v1/media/${encodeKey(key)}`, { method: "DELETE" });
    if (!response.ok && response.status !== 404) throw new Error(`No se pudo eliminar el medio (${response.status})`);
  }

  async list(prefix: string, cursor?: string): Promise<{ objects: MediaObjectMetadata[]; cursor: string | null }> {
    const response = await this.request("/v1/reconciliation/objects", {
      method: "POST",
      body: JSON.stringify({ prefix, cursor, limit: 1000 }),
    });
    const data = (await response.json().catch(() => ({}))) as {
      objects?: MediaObjectMetadata[];
      cursor?: string | null;
    };
    if (!response.ok || !Array.isArray(data.objects)) throw new Error(`No se pudo listar R2 (${response.status})`);
    return { objects: data.objects, cursor: data.cursor ?? null };
  }

  async serviceAbortMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    uploadId: string;
  }): Promise<void> {
    await this.abortMultipart(input);
  }

  publicUrl(key: string): string {
    this.ensureConfigured();
    return `${this.publicBaseUrl}/media/${encodeKey(key)}`;
  }
}

export class MediaAssetService {
  constructor(
    private readonly store: MongoMediaAssetStore,
    private readonly gateway = new MediaGatewayClient(),
    private readonly s3 = new S3CompatibleMediaClient(),
  ) {}

  private get s3ProviderSelected(): boolean {
    return process.env.MEDIA_STORAGE_PROVIDER === "s3";
  }

  get configured(): boolean {
    return this.s3ProviderSelected ? this.s3.configured : this.gateway.configured;
  }

  get multipartConfigured(): boolean {
    return this.configured;
  }

  get s3Configured(): boolean {
    return this.s3ProviderSelected && this.s3.configured;
  }

  get scannerConfigured(): boolean {
    const endpoint = process.env.MEDIA_SCANNER_URL;
    const token = process.env.MEDIA_SCANNER_TOKEN;
    return Boolean(endpoint && endpoint.trim() && token && token.trim());
  }

  async createUploadGrants(
    contentId: string,
    files: MediaUploadInput[],
    ownerId?: string,
  ): Promise<MediaUploadGrant[]> {
    if (!this.configured) throw new MediaStorageUnavailableError();
    if (this.s3ProviderSelected)
      throw new MediaStorageUnavailableError("Los grants simples S3 requieren la ruta multipart con escaneo CLEAN");
    const grants: MediaUploadGrant[] = [];
    for (const file of files) {
      const assetId = randomUUID();
      const key = `public/${monthKey()}/${contentId}/${assetId}.${extensionFor(file.contentType)}`;
      let reservation: MediaReservation;
      try {
        reservation = await this.store.reserveUpload({
          id: assetId,
          requestedContentId: contentId,
          key,
          contentType: file.contentType,
          sizeBytes: file.size,
          ownerId,
        });
        const grant = await this.gateway.createGrant({
          key,
          contentType: file.contentType,
          size: file.size,
          quota: {
            reservationId: reservation.reservationId,
            totalBytesAfterReservation: reservation.totalBytesAfterReservation,
            monthlyBytesAfterReservation: reservation.monthlyBytesAfterReservation,
          },
        });
        grants.push({ assetId, ...grant });
      } catch (error) {
        await this.store.cancelReservation(assetId).catch(() => undefined);
        throw error;
      }
    }
    return grants;
  }

  async createMultipartSession(
    ownerId: string,
    contentId: string,
    input: MediaMultipartInput,
  ): Promise<MediaMultipartSession> {
    if (!this.configured) throw new MediaStorageUnavailableError();
    const maxBytes = Number(process.env.MEDIA_MAX_MULTIPART_OBJECT_BYTES ?? 200 * 1024 * 1024);
    if (
      !Number.isSafeInteger(input.size) ||
      input.size <= Number(process.env.MEDIA_MAX_OBJECT_BYTES ?? 5 * 1024 * 1024) ||
      input.size > maxBytes
    ) {
      throw new MediaAssetConflictError("multipart_size_not_allowed");
    }
    const id = randomUUID();
    const prefix = (process.env.MEDIA_PRIVATE_PREFIX ?? "private/quarantine/").replace(/^\/+|\/+$/g, "") + "/";
    const key = `${prefix}${ownerId}/${monthKey()}/${contentId}/${id}`;
    const { reservation, reused } = await this.store.reserveMultipartUpload({
      id,
      ownerId,
      requestedContentId: contentId,
      idempotencyKey: input.idempotencyKey,
      key,
      contentType: input.contentType,
      sizeBytes: input.size,
    });
    if (["uploaded", "linked", "rejected", "deleted"].includes(reservation.status))
      throw new MediaAssetConflictError("upload_session_closed");
    if (["quarantined", "scanning"].includes(reservation.status))
      throw new MediaAssetConflictError(`multipart_${reservation.status}`);
    const sessionInput = {
      assetId: reservation._id,
      ownerId,
      contentId,
      key: reservation.key,
      contentType: reservation.contentType as MultipartMediaContentType,
      size: reservation.sizeBytes,
      quota: {
        reservationId: reservation.reservationId,
        totalBytesAfterReservation: reservation.totalBytesAfterReservation,
        monthlyBytesAfterReservation: reservation.monthlyBytesAfterReservation,
      },
    };
    const session = this.s3ProviderSelected
      ? reservation.uploadId
        ? await this.s3.renewMultipart({ ...sessionInput, uploadId: reservation.uploadId })
        : await this.s3.createMultipart(sessionInput)
      : reservation.uploadId
        ? await this.gateway.renewMultipart({
            assetId: reservation._id,
            ownerId,
            contentId,
            uploadId: reservation.uploadId,
          })
        : await this.gateway.createMultipart(sessionInput);
    await this.store.setMultipartUploadId(reservation._id, ownerId, session.uploadId);
    return { ...session, reused: Boolean(reused || ("reused" in session && session.reused)) };
  }

  async resumeMultipartSession(assetId: string, ownerId: string): Promise<MediaMultipartSession> {
    if (!this.configured) throw new MediaStorageUnavailableError();
    const asset = await this.store.getOwned(assetId, ownerId);
    if (!asset || !asset.uploadId || !asset.requestedContentId) throw new MediaAssetNotFoundError(assetId);
    if (asset.status !== "pending" && asset.status !== "quarantined")
      throw new MediaAssetConflictError(`multipart_${asset.status}`);
    if (this.s3ProviderSelected && asset.status === "quarantined") {
      return {
        assetId,
        uploadId: asset.uploadId,
        grant: asset.uploadId,
        key: asset.key,
        expiresAt: Math.floor(Date.now() / 1000) + this.s3.urlTtlSeconds,
        partSize: this.s3.partSize,
        partCount: Math.ceil(asset.sizeBytes / this.s3.partSize),
        partUploadMode: "presigned",
        uploadUrlTemplate: "",
        status: "quarantined",
        parts: [],
      };
    }
    const input = {
      assetId,
      ownerId,
      contentId: asset.requestedContentId,
      key: asset.key,
      contentType: asset.contentType,
      size: asset.sizeBytes,
      uploadId: asset.uploadId,
    };
    const session = this.s3ProviderSelected
      ? await this.s3.renewMultipart(input)
      : await this.gateway.renewMultipart(input);
    const listed = this.s3ProviderSelected
      ? await this.s3.listMultipart(session.uploadId, session.key)
      : await this.gateway.listMultipart(session.grant);
    return { ...session, status: listed.status, parts: listed.parts };
  }

  async presignMultipartPart(
    assetId: string,
    ownerId: string,
    partNumber: number,
    sha256: string,
  ): Promise<{ url: string; headers: Record<string, string>; expiresAt: number }> {
    if (!this.s3Configured) throw new MediaStorageUnavailableError();
    const asset = await this.store.getOwned(assetId, ownerId);
    if (!asset || !asset.uploadId || asset.status !== "pending") throw new MediaAssetNotFoundError(assetId);
    const partSize = this.s3.partSize;
    const partCount = Math.ceil(asset.sizeBytes / partSize);
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > partCount)
      throw new MediaAssetConflictError("multipart_part_number_invalid");
    const expectedSize = partNumber === partCount ? asset.sizeBytes - partSize * (partCount - 1) : partSize;
    return this.s3.presignMultipartPart({
      key: asset.key,
      uploadId: asset.uploadId,
      partNumber,
      size: expectedSize,
      sha256,
    });
  }

  async completeMultipartUpload(assetId: string, ownerId: string): Promise<MediaAssetResponse> {
    if (!this.configured) throw new MediaStorageUnavailableError();
    const asset = await this.store.getOwned(assetId, ownerId);
    if (!asset || !asset.uploadId || !asset.requestedContentId) throw new MediaAssetNotFoundError(assetId);
    if (asset.status === "uploaded" || asset.status === "linked") return this.toResponse(asset);
    const wasPending = asset.status === "pending";
    if (asset.status === "pending" || asset.status === "quarantined") {
      const input = {
        assetId,
        ownerId,
        contentId: asset.requestedContentId,
        key: asset.key,
        contentType: asset.contentType,
        size: asset.sizeBytes,
        uploadId: asset.uploadId,
      };
      const result =
        this.s3ProviderSelected && asset.status === "quarantined"
          ? { key: asset.key, size: asset.sizeBytes, status: "quarantined" }
          : this.s3ProviderSelected
            ? await this.completeS3Multipart(input)
            : await this.completeGatewayMultipart(input);
      if (result.size !== asset.sizeBytes) throw new Error("El gateway no confirmó el tamaño de la cuarentena");
      if (result.status === "clean" && result.key) {
        return this.toResponse(await this.store.markPromotedClean(assetId, ownerId, result.key));
      }
      if (result.status !== "quarantined") throw new Error("El gateway no confirmó el estado de cuarentena");
      if (wasPending) await this.store.markQuarantined(assetId, ownerId);
    } else {
      throw new MediaAssetConflictError(`multipart_${asset.status}`);
    }
    if (!this.scannerConfigured) throw new MediaScannerUnavailableError();
    const claimed = await this.store.claimScan(assetId, ownerId);
    if (!claimed) throw new MediaAssetConflictError("scan_in_progress");
    try {
      const result = await this.scanMultipartAsset(claimed);
      if (result.status === "infected") {
        await this.store.finishRejectedScan(assetId, ownerId, result.reason || "malware_detected");
        await (
          this.s3ProviderSelected
            ? this.s3.deleteQuarantineByKey(claimed.key, claimed.uploadId ?? undefined)
            : this.gateway.deleteQuarantine({ assetId, ownerId, contentId: claimed.requestedContentId! })
        ).catch((error) => this.store.recordError(assetId, error instanceof Error ? error.message : String(error)));
        throw new MediaMalwareDetectedError();
      }
      if (result.status !== "clean")
        throw new MediaScannerUnavailableError("El escáner devolvió un resultado no concluyente");
      const promoted = this.s3ProviderSelected
        ? await this.s3.promoteQuarantineByKey(
            claimed.key,
            `public/${monthKey()}/${claimed.requestedContentId}/${assetId}`,
          )
        : await this.gateway.promoteQuarantine(ownerId, assetId, claimed.requestedContentId!);
      const clean = await this.store.finishCleanScan(assetId, ownerId, promoted.key);
      return this.toResponse(clean);
    } catch (error) {
      if (!(error instanceof MediaMalwareDetectedError))
        await this.store.failScan(assetId, ownerId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async completeS3Multipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    key: string;
    contentType: string;
    size: number;
    uploadId: string;
  }): Promise<{ key: string; size: number; status: string }> {
    const session = await this.s3.renewMultipart(input);
    return this.s3.completeMultipart({
      key: session.key,
      uploadId: session.uploadId,
      size: input.size,
      partSize: session.partSize,
      partCount: session.partCount,
    });
  }

  private async completeGatewayMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    key: string;
    contentType: string;
    size: number;
    uploadId: string;
  }): Promise<{ key: string; size: number; status: string }> {
    const session = await this.gateway.renewMultipart(input);
    return this.gateway.completeMultipart(session.grant);
  }

  async abortMultipartUpload(assetId: string, ownerId: string): Promise<void> {
    const asset = await this.store.getOwned(assetId, ownerId);
    if (!asset) throw new MediaAssetNotFoundError(assetId);
    if (asset.status === "deleted" || asset.status === "rejected") return;
    if (asset.status === "scanning") throw new MediaAssetConflictError("scan_in_progress");
    if (asset.status === "pending" && asset.uploadId && asset.requestedContentId) {
      if (this.s3ProviderSelected) await this.s3.abortMultipart(asset.key, asset.uploadId);
      else
        await this.gateway.serviceAbortMultipart({
          assetId,
          ownerId,
          contentId: asset.requestedContentId,
          uploadId: asset.uploadId,
        });
    } else if (asset.status === "quarantined") {
      if (!asset.requestedContentId) throw new MediaAssetNotFoundError(assetId);
      if (this.s3ProviderSelected) await this.s3.deleteQuarantineByKey(asset.key, asset.uploadId ?? undefined);
      else await this.gateway.deleteQuarantine({ assetId, ownerId, contentId: asset.requestedContentId });
    } else {
      throw new MediaAssetConflictError(`multipart_${asset.status}`);
    }
    await this.store.markDeleted(assetId);
  }

  async readPublicObject(key: string, range?: string) {
    if (!this.s3Configured || !key.startsWith("public/")) return null;
    return this.s3.readPublicObject(key, range);
  }

  async inspectPublicObject(key: string) {
    if (!this.s3Configured || !key.startsWith("public/")) return null;
    return this.s3.inspect(key);
  }

  private async scanMultipartAsset(
    asset: MediaAssetRecord,
  ): Promise<{ status: "clean" | "infected" | "unknown"; reason?: string }> {
    const endpoint = process.env.MEDIA_SCANNER_URL;
    const scannerToken = process.env.MEDIA_SCANNER_TOKEN;
    if (!endpoint || !scannerToken || !asset.ownerId) throw new MediaScannerUnavailableError();
    const source = this.s3ProviderSelected
      ? await this.s3.readQuarantineByKey(asset.key)
      : await this.gateway.readQuarantine(asset.ownerId, asset._id);
    if (!source.ok || !source.body)
      throw new MediaScannerUnavailableError(`No se pudo leer cuarentena para escaneo (${source.status})`);
    const headers = new Headers({
      "Content-Type": asset.contentType,
      "Content-Length": String(asset.sizeBytes),
      "X-Afterstage-Asset-Id": asset._id,
      "X-Afterstage-Content-Id": asset.requestedContentId ?? "",
    });
    headers.set("Authorization", `Bearer ${scannerToken}`);
    const scannerResponse = await fetch(endpoint, {
      method: "POST",
      headers,
      body: source.body,
      duplex: "half",
      signal: AbortSignal.timeout(Number(process.env.MEDIA_SCANNER_TIMEOUT_MS ?? 10 * 60_000)),
    } as RequestInit & { duplex: "half" });
    if (!scannerResponse.ok) throw new MediaScannerUnavailableError(`El escáner respondió ${scannerResponse.status}`);
    const data = (await scannerResponse.json().catch(() => ({}))) as {
      result?: unknown;
      reason?: unknown;
      bytesScanned?: unknown;
      sha256?: unknown;
    };
    if (
      data.result === "clean" &&
      data.bytesScanned === asset.sizeBytes &&
      typeof data.sha256 === "string" &&
      /^[a-f0-9]{64}$/i.test(data.sha256)
    )
      return { status: "clean" };
    if (data.result === "infected")
      return { status: "infected", reason: typeof data.reason === "string" ? data.reason : "malware_detected" };
    return { status: "unknown" };
  }

  async completeUpload(assetId: string, ownerId?: string): Promise<MediaAssetResponse> {
    if (this.s3ProviderSelected) throw new MediaAssetConflictError("s3_multipart_scan_required");
    const asset = ownerId ? await this.store.getOwned(assetId, ownerId) : await this.store.get(assetId);
    if (!asset || asset.status === "deleted") throw new MediaAssetNotFoundError(assetId);
    if (asset.ownerId && asset.ownerId !== ownerId) throw new MediaAssetNotFoundError(assetId);
    const object = this.s3ProviderSelected ? await this.s3.inspect(asset.key) : await this.gateway.inspect(asset.key);
    if (!object) throw new Error("La foto todavía no está disponible en R2");
    if (object.size !== asset.sizeBytes || object.contentType !== asset.contentType) {
      await this.gateway.remove(asset.key).catch(() => undefined);
      await this.store.cancelReservation(assetId);
      throw new Error("El objeto subido no coincide con la reserva");
    }
    const uploaded = await this.store.markUploaded(assetId);
    return this.toResponse(uploaded);
  }

  async syncContentAssets(contentId: string, assets: ContentItem["assets"]): Promise<void> {
    const ids = assets
      .filter((asset) => asset.storage === "r2" || asset.storage === "s3")
      .map((asset) => asset.mediaAssetId || asset.id)
      .filter(Boolean);
    await this.store.syncContentAssets(contentId, ids);
  }

  async removeAsset(assetId: string, ownerId?: string): Promise<void> {
    const asset = ownerId ? await this.store.getOwned(assetId, ownerId) : await this.store.get(assetId);
    if (!asset || asset.status === "deleted") return;
    if (asset.ownerId && asset.ownerId !== ownerId) throw new MediaAssetNotFoundError(assetId);
    if (this.configured) {
      if (this.s3ProviderSelected) await this.s3.remove(asset.key);
      else await this.gateway.remove(asset.key);
    }
    await this.store.markDeleted(assetId);
  }

  async cleanup(now = new Date()): Promise<number> {
    if (!this.configured) return 0;
    const candidates = await this.store.cleanupCandidates(now);
    let removed = 0;
    for (const asset of candidates) {
      try {
        if (
          asset.ownerId &&
          asset.requestedContentId &&
          asset.uploadId &&
          ["pending", "quarantined", "scanning", "rejected"].includes(asset.status)
        ) {
          if (this.s3ProviderSelected) await this.s3.deleteQuarantineByKey(asset.key, asset.uploadId ?? undefined);
          else
            await this.gateway.deleteQuarantine({
              assetId: asset._id,
              ownerId: asset.ownerId,
              contentId: asset.requestedContentId,
            });
        } else {
          if (this.s3ProviderSelected) await this.s3.remove(asset.key);
          else await this.gateway.remove(asset.key);
        }
        await this.store.markDeleted(asset._id);
        removed += 1;
      } catch (error) {
        await this.store.recordError(asset._id, error instanceof Error ? error.message : String(error));
      }
    }
    return removed;
  }

  async reconcile(now = new Date()): Promise<{ scanned: number; orphaned: number; missing: number }> {
    if (!this.configured) return { scanned: 0, orphaned: 0, missing: 0 };
    const seen = new Set<string>();
    let cursor: string | undefined;
    let scanned = 0;
    let orphaned = 0;
    do {
      const page = this.s3ProviderSelected
        ? await this.s3.list("public/", cursor)
        : await this.gateway.list("public/", cursor);
      for (const object of page.objects) {
        seen.add(object.key);
        scanned += 1;
        const known = await this.store.getByKey(object.key);
        if (!known) {
          await this.store.recordOrphan(object, now);
          orphaned += 1;
        }
      }
      cursor = page.cursor ?? undefined;
    } while (cursor);
    const missing = await this.store.markMissing(seen, now);
    return { scanned, orphaned, missing };
  }

  private toResponse(asset: MediaAssetRecord): MediaAssetResponse {
    return {
      id: asset._id,
      mediaAssetId: asset._id,
      storage: this.s3ProviderSelected ? "s3" : "r2",
      key: asset.key,
      url: this.s3ProviderSelected ? this.s3.publicUrl(asset.key) : this.gateway.publicUrl(asset.key),
      mediaType: asset.contentType.startsWith("video/") ? "video" : "image",
      altText: "",
      credit: "",
    };
  }
}
