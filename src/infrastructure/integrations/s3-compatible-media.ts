import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import type { MediaObjectMetadata } from "../persistence/mongo-media-assets.js";

const MiB = 1024 * 1024;
const encodeKey = (key: string): string => key.split("/").map(encodeURIComponent).join("/");
const sha256Valid = (hex: string): boolean => /^[a-f0-9]{64}$/i.test(hex);
const toBase64 = (hex: string): string => Buffer.from(hex, "hex").toString("base64");
const toHex = (value?: string): string =>
  value && /^[A-Za-z0-9+/]{43}=$/.test(value) ? Buffer.from(value, "base64").toString("hex") : "";

export class S3CompatibleMediaClient {
  readonly providerType = "s3" as const;
  private readonly endpoint = (process.env.MEDIA_S3_ENDPOINT_URL ?? "").replace(/\/$/, "");
  private readonly presignEndpoint = (process.env.MEDIA_S3_PRESIGN_ENDPOINT_URL ?? this.endpoint).replace(/\/$/, "");
  private readonly bucket = process.env.MEDIA_S3_BUCKET ?? "";
  private readonly publicBase = (process.env.MEDIA_PUBLIC_BASE_URL ?? "").replace(/\/$/, "");
  private readonly region = process.env.MEDIA_S3_REGION ?? "us-east-1";
  private readonly accessKey = process.env.MEDIA_S3_ACCESS_KEY_ID ?? "";
  private readonly secretKey = process.env.MEDIA_S3_SECRET_ACCESS_KEY ?? "";
  readonly partSize = this.intSetting("MEDIA_S3_MULTIPART_PART_BYTES", 8 * MiB, 5 * MiB, 64 * MiB);
  readonly urlTtlSeconds = this.intSetting("MEDIA_S3_PRESIGN_TTL_SECONDS", 300, 60, 900);
  private readonly forcePathStyle = process.env.MEDIA_S3_FORCE_PATH_STYLE !== "false";
  private internal?: S3Client;
  private signerClient?: S3Client;

  get configured(): boolean {
    if (
      process.env.MEDIA_STORAGE_PROVIDER !== "s3" ||
      !(this.endpoint && this.presignEndpoint && this.bucket && this.publicBase && this.accessKey && this.secretKey)
    )
      return false;
    try {
      const url = new URL(this.presignEndpoint);
      const testHttp =
        process.env.NODE_ENV !== "production" &&
        process.env.MEDIA_S3_ALLOW_HTTP_FOR_TESTS === "true" &&
        ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
      return url.protocol === "https:" || testHttp;
    } catch {
      return false;
    }
  }

  private intSetting(name: string, fallback: number, min: number, max: number): number {
    const value = Number(process.env[name] ?? fallback);
    return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
  }

  private createClient(endpoint: string): S3Client {
    return new S3Client({
      endpoint,
      region: this.region,
      forcePathStyle: this.forcePathStyle,
      credentials: { accessKeyId: this.accessKey, secretAccessKey: this.secretKey },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  private getClient(): S3Client {
    if (!this.configured) throw new Error("El proveedor S3 compatible no está configurado");
    return (this.internal ??= this.createClient(this.endpoint));
  }

  private getSigner(): S3Client {
    if (!this.configured) throw new Error("El proveedor S3 compatible no está configurado");
    return (this.signerClient ??= this.createClient(this.presignEndpoint));
  }

  async createMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    key: string;
    contentType: string;
    size: number;
  }) {
    const partCount = Math.ceil(input.size / this.partSize);
    if (!Number.isSafeInteger(input.size) || input.size <= 0 || partCount > 10_000)
      throw new Error("multipart_size_invalid");
    const result = await this.getClient().send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: input.key,
        ContentType: input.contentType,
        ChecksumAlgorithm: "SHA256",
        Metadata: {
          "afterstage-asset-id": input.assetId,
          "afterstage-owner-id": input.ownerId,
          "afterstage-content-id": input.contentId,
          "afterstage-state": "quarantine",
          "afterstage-size": String(input.size),
        },
      }),
    );
    if (!result.UploadId) throw new Error("s3_upload_id_missing");
    return {
      assetId: input.assetId,
      uploadId: result.UploadId,
      grant: result.UploadId,
      key: input.key,
      expiresAt: Math.floor(Date.now() / 1000) + this.urlTtlSeconds,
      partSize: this.partSize,
      partCount,
      partUploadMode: "presigned" as const,
      uploadUrlTemplate: "",
    };
  }

  async renewMultipart(input: {
    assetId: string;
    ownerId: string;
    contentId: string;
    key: string;
    contentType: string;
    size: number;
    uploadId: string;
  }) {
    const result = await this.listMultipart(input.uploadId, input.key);
    if (result.status !== "uploading") throw new Error("multipart_session_closed");
    return {
      assetId: input.assetId,
      uploadId: input.uploadId,
      grant: input.uploadId,
      key: input.key,
      expiresAt: Math.floor(Date.now() / 1000) + this.urlTtlSeconds,
      partSize: this.partSize,
      partCount: Math.ceil(input.size / this.partSize),
      partUploadMode: "presigned" as const,
      uploadUrlTemplate: "",
      parts: result.parts,
      reused: true,
    };
  }

  async presignMultipartPart(input: {
    key: string;
    uploadId: string;
    partNumber: number;
    size: number;
    sha256: string;
  }): Promise<{ url: string; headers: Record<string, string>; expiresAt: number }> {
    if (!sha256Valid(input.sha256)) throw new Error("multipart_checksum_invalid");
    if (!Number.isSafeInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > 10_000)
      throw new Error("multipart_part_number_invalid");
    if (!Number.isSafeInteger(input.size) || input.size < 1 || input.size > this.partSize)
      throw new Error("multipart_part_size_invalid");
    const checksum = toBase64(input.sha256);
    const url = await getSignedUrl(
      this.getSigner(),
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: input.key,
        UploadId: input.uploadId,
        PartNumber: input.partNumber,
        ContentLength: input.size,
        ChecksumSHA256: checksum,
      }),
      {
        expiresIn: this.urlTtlSeconds,
        signableHeaders: new Set(["content-length", "x-amz-checksum-sha256"]),
        unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
      },
    );
    return {
      url,
      headers: { "x-amz-checksum-sha256": checksum },
      expiresAt: Math.floor(Date.now() / 1000) + this.urlTtlSeconds,
    };
  }

  async listMultipart(
    uploadId: string,
    key: string,
  ): Promise<{
    status: string;
    parts: Array<{ partNumber: number; etag: string; size: number; sha256: string; uploadedAt: string }>;
  }> {
    const parts: Array<{ partNumber: number; etag: string; size: number; sha256: string; uploadedAt: string }> = [];
    let marker: string | undefined;
    do {
      const page = await this.getClient().send(
        new ListPartsCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: marker,
        }),
      );
      for (const part of page.Parts ?? []) {
        if (!part.PartNumber || !part.ETag || part.Size === undefined || !part.LastModified) continue;
        parts.push({
          partNumber: part.PartNumber,
          etag: part.ETag,
          size: part.Size,
          sha256: toHex(part.ChecksumSHA256),
          uploadedAt: part.LastModified.toISOString(),
        });
      }
      marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    } while (marker !== undefined);
    return { status: "uploading", parts };
  }

  async completeMultipart(input: {
    key: string;
    uploadId: string;
    size: number;
    partSize: number;
    partCount: number;
  }): Promise<{ key: string; size: number; status: string }> {
    const listed = await this.listMultipart(input.uploadId, input.key);
    if (listed.parts.length !== input.partCount) throw new Error("multipart_parts_incomplete");
    let total = 0;
    const parts: CompletedPart[] = listed.parts.map((part, index) => {
      const partNumber = index + 1;
      const expectedSize =
        partNumber === input.partCount ? input.size - input.partSize * (input.partCount - 1) : input.partSize;
      if (part.partNumber !== partNumber || part.size !== expectedSize || !part.etag || !sha256Valid(part.sha256))
        throw new Error("multipart_part_mismatch");
      total += part.size;
      return { PartNumber: partNumber, ETag: part.etag, ChecksumSHA256: toBase64(part.sha256) };
    });
    if (total !== input.size) throw new Error("multipart_total_size_mismatch");
    await this.getClient().send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: input.key,
        UploadId: input.uploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
    const object = await this.inspect(input.key);
    if (!object || object.size !== input.size) {
      await this.remove(input.key).catch(() => undefined);
      throw new Error("multipart_completed_size_mismatch");
    }
    return { key: input.key, size: object.size, status: "quarantined" };
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await this.getClient().send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
    await this.remove(key).catch(() => undefined);
  }

  async readQuarantineByKey(key: string): Promise<Response> {
    if (!key.startsWith("private/quarantine/")) throw new Error("quarantine_key_invalid");
    const object = await this.getClient().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!object.Body) throw new Error("quarantine_object_empty");
    return new Response(object.Body.transformToWebStream(), {
      headers: {
        "Content-Length": String(object.ContentLength ?? 0),
        "Content-Type": object.ContentType ?? "application/octet-stream",
      },
    });
  }

  async promoteQuarantineByKey(sourceKey: string, targetKey: string): Promise<{ key: string }> {
    if (!sourceKey.startsWith("private/quarantine/") || !targetKey.startsWith("public/"))
      throw new Error("quarantine_promotion_prefix_invalid");
    const source = await this.inspect(sourceKey);
    if (!source) throw new Error("quarantine_object_missing");
    await this.getClient().send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: targetKey,
        CopySource: `${this.bucket}/${encodeKey(sourceKey)}`,
        MetadataDirective: "REPLACE",
        Metadata: { "afterstage-state": "clean" },
        ContentType: source.contentType,
      }),
    );
    const target = await this.inspect(targetKey);
    if (!target || target.size !== source.size || target.contentType !== source.contentType) {
      await this.remove(targetKey).catch(() => undefined);
      throw new Error("quarantine_promotion_verify_failed");
    }
    await this.remove(sourceKey);
    return { key: targetKey };
  }

  async deleteQuarantineByKey(key: string, uploadId?: string): Promise<void> {
    if (!key.startsWith("private/quarantine/")) throw new Error("quarantine_key_invalid");
    if (uploadId) await this.abortMultipart(key, uploadId).catch(() => undefined);
    else await this.remove(key);
  }

  async inspect(key: string): Promise<MediaObjectMetadata | null> {
    try {
      const value = await this.getClient().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { key, size: value.ContentLength ?? 0, contentType: value.ContentType ?? "", etag: value.ETag ?? "" };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "name" in error &&
        ["NotFound", "NoSuchKey"].includes(String(error.name))
      )
        return null;
      throw error;
    }
  }

  async remove(key: string): Promise<void> {
    await this.getClient().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async list(prefix: string, cursor?: string): Promise<{ objects: MediaObjectMetadata[]; cursor: string | null }> {
    const page = await this.getClient().send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: cursor,
        MaxKeys: 1000,
      }),
    );
    return {
      objects: (page.Contents ?? []).flatMap((item) =>
        item.Key ? [{ key: item.Key, size: item.Size ?? 0, contentType: "", etag: item.ETag ?? "" }] : [],
      ),
      cursor: page.IsTruncated ? (page.NextContinuationToken ?? null) : null,
    };
  }

  publicUrl(key: string): string {
    if (!this.configured || !key.startsWith("public/")) throw new Error("media_not_clean");
    return `${this.publicBase}/media/${encodeKey(key)}`;
  }

  async readPublicObject(
    key: string,
    range?: string,
  ): Promise<{
    status: number;
    body: Readable;
    size: number;
    contentType: string;
    etag: string;
    contentRange?: string;
    lastModified?: string;
  } | null> {
    if (!key.startsWith("public/")) return null;
    try {
      const object = await this.getClient().send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: range }));
      if (!object.Body) return null;
      return {
        status: object.ContentRange ? 206 : 200,
        body: object.Body as unknown as Readable,
        size: object.ContentLength ?? 0,
        contentType: object.ContentType ?? "application/octet-stream",
        etag: object.ETag ?? "",
        contentRange: object.ContentRange,
        lastModified: object.LastModified?.toUTCString(),
      };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "name" in error &&
        ["NotFound", "NoSuchKey"].includes(String(error.name))
      )
        return null;
      throw error;
    }
  }
}
