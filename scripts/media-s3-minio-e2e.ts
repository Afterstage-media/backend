import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { MediaAssetService, MediaMalwareDetectedError } from "../src/infrastructure/integrations/media-storage.js";
import { MediaAssetConflictError } from "../src/infrastructure/persistence/mongo-media-assets.js";

const MiB = 1024 * 1024;
const size = 25 * MiB;
const partSize = 5 * MiB;
const origin = process.env.MEDIA_S3_E2E_ORIGIN ?? "http://localhost:5173";
const endpoint = process.env.MEDIA_S3_ENDPOINT_URL ?? "http://127.0.0.1:19002";
const bucket = process.env.MEDIA_S3_BUCKET ?? "afterstage-media-e2e";
const accessKeyId = process.env.MEDIA_S3_ACCESS_KEY_ID ?? "afterstage_e2e";
const secretAccessKey = process.env.MEDIA_S3_SECRET_ACCESS_KEY ?? "afterstage_e2e_secret_1234567890";
const scannerUrl = process.env.MEDIA_SCANNER_URL ?? "http://127.0.0.1:18080/scan";
const scannerToken = process.env.MEDIA_SCANNER_TOKEN ?? "synthetic-e2e-scanner-token";

process.env.MEDIA_STORAGE_PROVIDER = "s3";
process.env.MEDIA_S3_ENDPOINT_URL = endpoint;
process.env.MEDIA_S3_PRESIGN_ENDPOINT_URL = endpoint;
process.env.MEDIA_S3_BUCKET = bucket;
process.env.MEDIA_S3_REGION = "us-east-1";
process.env.MEDIA_S3_ACCESS_KEY_ID = accessKeyId;
process.env.MEDIA_S3_SECRET_ACCESS_KEY = secretAccessKey;
process.env.MEDIA_S3_FORCE_PATH_STYLE = "true";
process.env.MEDIA_S3_MULTIPART_PART_BYTES = String(partSize);
process.env.MEDIA_S3_PRESIGN_TTL_SECONDS = "300";
process.env.MEDIA_S3_ALLOW_HTTP_FOR_TESTS = "true";
process.env.MEDIA_PUBLIC_BASE_URL = "http://127.0.0.1:8787";
process.env.MEDIA_SCANNER_URL = scannerUrl;
process.env.MEDIA_SCANNER_TOKEN = scannerToken;
process.env.MEDIA_MAX_MULTIPART_OBJECT_BYTES = String(64 * MiB);

const s3 = new S3Client({
  endpoint,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

const assets = new Map<string, Record<string, any>>();
const store = {
  async reserveMultipartUpload(input: Record<string, any>) {
    const asset = {
      _id: input.id,
      reservationId: "synthetic-reservation",
      requestedContentId: input.requestedContentId,
      key: input.key,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      monthKey: new Date().toISOString().slice(0, 7),
      status: "pending",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: null,
      deleteAfter: null,
      uploadedAt: null,
      linkedAt: null,
      deletedAt: null,
      lastError: null,
      scanStatus: "pending",
      ownerId: input.ownerId,
      idempotencyKey: input.idempotencyKey,
      uploadId: null,
      totalBytesAfterReservation: input.sizeBytes,
      monthlyBytesAfterReservation: input.sizeBytes,
    };
    assets.set(asset._id, asset);
    return { reservation: asset, reused: false };
  },
  async setMultipartUploadId(id: string, ownerId: string, uploadId: string) {
    const asset = assets.get(id);
    assert(asset && asset.ownerId === ownerId);
    asset.uploadId = uploadId;
  },
  async getOwned(id: string, ownerId: string) {
    const asset = assets.get(id);
    return asset?.ownerId === ownerId ? { ...asset } : undefined;
  },
  async markQuarantined(id: string) {
    const asset = assets.get(id)!;
    asset.status = "quarantined";
    return { ...asset };
  },
  async claimScan(id: string, ownerId: string) {
    const asset = assets.get(id);
    if (!asset || asset.ownerId !== ownerId || asset.status !== "quarantined") return undefined;
    asset.status = "scanning";
    asset.scanStatus = "scanning";
    return { ...asset };
  },
  async finishCleanScan(id: string, ownerId: string, key: string) {
    const asset = assets.get(id)!;
    assert.equal(asset.ownerId, ownerId);
    asset.status = "uploaded";
    asset.scanStatus = "clean";
    asset.key = key;
    return { ...asset };
  },
  async finishRejectedScan(id: string, ownerId: string, reason: string) {
    const asset = assets.get(id)!;
    assert.equal(asset.ownerId, ownerId);
    asset.status = "rejected";
    asset.scanStatus = "infected";
    asset.lastError = reason;
  },
  async failScan(id: string, _ownerId: string, error: string) {
    const asset = assets.get(id)!;
    asset.status = "quarantined";
    asset.scanStatus = "unknown";
    asset.lastError = error;
  },
  async markDeleted(id: string) {
    const asset = assets.get(id)!;
    asset.status = "deleted";
  },
  async recordError(id: string, error: string) {
    const asset = assets.get(id);
    if (asset) asset.lastError = error;
  },
};

const service = new MediaAssetService(store as never);
const makePng = (withEicar = false) => {
  const file = Buffer.alloc(size);
  Buffer.from("\x89PNG\r\n\x1a\n", "binary").copy(file, 0);
  if (withEicar) {
    const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
    eicar.copy(file, 1024);
  }
  return file;
};
const digestHex = (part: Buffer) => createHash("sha256").update(part).digest("hex");
const uploadPart = async (assetId: string, ownerId: string, partNumber: number, part: Buffer) => {
  const signed = await service.presignMultipartPart(assetId, ownerId, partNumber, digestHex(part));
  const response = await fetch(signed.url, {
    method: "PUT",
    headers: { ...signed.headers, "Content-Length": String(part.length) },
    body: part,
  });
  assert.equal(response.status, 200, `UploadPart ${partNumber} rejected: ${response.status}`);
  assert.ok(response.headers.get("etag"), "MinIO CORS must expose ETag");
};

try {
  await s3.send(new HeadBucketCommand({ Bucket: bucket }));
} catch {
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
}
console.log("using configured isolated synthetic MinIO bucket");

await assert.rejects(
  () =>
    service.createMultipartSession("synthetic-owner", "synthetic-content", {
      contentType: "image/png",
      size: 64 * MiB + 1,
      idempotencyKey: "synthetic-oversize-e2e",
    }),
  (error) => error instanceof MediaAssetConflictError,
);
const clean = makePng();
console.log("creating synthetic multipart session");
const created = await service.createMultipartSession("synthetic-owner", "synthetic-content", {
  contentType: "image/png",
  size: clean.length,
  idempotencyKey: "synthetic-clean-e2e",
});
console.log("session created", created.partCount);
assert.equal(created.partCount, 5);
assert.equal(created.partUploadMode, "presigned");
await assert.rejects(
  () => service.completeUpload(created.assetId, "synthetic-owner"),
  (error) => error instanceof MediaAssetConflictError && error.message === "s3_multipart_scan_required",
);

const probePart = clean.subarray(0, partSize);
const probeUrl = await service.presignMultipartPart(created.assetId, "synthetic-owner", 1, digestHex(probePart));
console.log("checking CORS preflight");
const preflight = await fetch(probeUrl.url, {
  method: "OPTIONS",
  headers: {
    Origin: origin,
    "Access-Control-Request-Method": "PUT",
    "Access-Control-Request-Headers": "x-amz-checksum-sha256",
  },
});
assert.ok(preflight.status >= 200 && preflight.status < 300, `CORS preflight status ${preflight.status}`);
assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /PUT/);
assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-amz-checksum-sha256/i);

const firstPartGrant = await service.presignMultipartPart(created.assetId, "synthetic-owner", 1, digestHex(probePart));
const wrongLength = await fetch(firstPartGrant.url, {
  method: "PUT",
  headers: { ...firstPartGrant.headers, "Content-Length": String(probePart.length - 1) },
  body: probePart.subarray(0, probePart.length - 1),
});
assert.notEqual(wrongLength.status, 200, "a signed part must reject a different Content-Length");

const active = { count: 0, peak: 0 };
console.log("uploading four parts");
await Promise.all(
  [1, 2, 3, 4].map(async (partNumber) => {
    active.count += 1;
    active.peak = Math.max(active.peak, active.count);
    const from = (partNumber - 1) * partSize;
    await uploadPart(created.assetId, "synthetic-owner", partNumber, clean.subarray(from, from + partSize));
    active.count -= 1;
  }),
);
assert.equal(active.peak, 4, "the test must exercise four parallel parts");

const controller = new AbortController();
const finalPart = clean.subarray(4 * partSize);
const signedFinal = await service.presignMultipartPart(created.assetId, "synthetic-owner", 5, digestHex(finalPart));
let transmitted = 4 * partSize;
let pushed = false;
const partialStream = new ReadableStream<Uint8Array>({
  pull(stream) {
    if (pushed) return;
    pushed = true;
    const partial = finalPart.subarray(0, Math.floor(partSize / 2));
    transmitted += partial.length;
    stream.enqueue(partial);
    setTimeout(() => controller.abort(), 200);
  },
});
await fetch(signedFinal.url, {
  method: "PUT",
  headers: { ...signedFinal.headers, "Content-Length": String(finalPart.length) },
  body: partialStream,
  duplex: "half",
  signal: controller.signal,
} as RequestInit & { duplex: "half" }).catch(() => undefined);
assert.ok(transmitted >= Math.floor(size * 0.9), `interruption must occur after 90% (${transmitted}/${size})`);

console.log("reconciling remote parts after interruption");
const resumed = await service.resumeMultipartSession(created.assetId, "synthetic-owner");
assert.equal(resumed.parts?.length, 4, "only four complete remote parts should survive interruption");
await uploadPart(created.assetId, "synthetic-owner", 5, finalPart);
console.log("completing and scanning clean fixture");
const cleanAsset = await service.completeMultipartUpload(created.assetId, "synthetic-owner");
assert.equal(cleanAsset.storage, "s3");
assert.equal(assets.get(created.assetId)?.scanStatus, "clean");
assert.ok(cleanAsset.key.startsWith("public/"));

const ranged = await service.readPublicObject(cleanAsset.key, "bytes=0-3");
assert.equal(ranged?.status, 206);
assert.equal(ranged?.size, 4);
assert.equal(ranged?.contentRange, `bytes 0-3/${size}`);
const rangeBytes: Buffer[] = [];
for await (const chunk of ranged!.body) rangeBytes.push(Buffer.from(chunk));
assert.equal(Buffer.concat(rangeBytes).length, 4);

const privateProbe = await fetch(`${endpoint}/${bucket}/private/quarantine/synthetic-owner/not-public`);
assert.equal(privateProbe.status, 403, "private bucket must not expose unauthenticated objects");

console.log("checking infected fixture rejection");
const infected = makePng(true);
const infectedSession = await service.createMultipartSession("synthetic-owner", "synthetic-content", {
  contentType: "image/png",
  size: infected.length,
  idempotencyKey: "synthetic-eicar-e2e",
});
for (let partNumber = 1; partNumber <= infectedSession.partCount; partNumber += 1) {
  const start = (partNumber - 1) * infectedSession.partSize;
  await uploadPart(
    infectedSession.assetId,
    "synthetic-owner",
    partNumber,
    infected.subarray(start, Math.min(start + infectedSession.partSize, infected.length)),
  );
}
const infectedScanner = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks);
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(
    JSON.stringify({
      result: "infected",
      reason: "synthetic_scanner_rejection",
      bytesScanned: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
    }),
  );
});
await new Promise<void>((resolve) => infectedScanner.listen(0, "127.0.0.1", resolve));
const address = infectedScanner.address();
assert.ok(address && typeof address === "object");
process.env.MEDIA_SCANNER_URL = `http://127.0.0.1:${address.port}/scan`;
try {
  await assert.rejects(
    () => service.completeMultipartUpload(infectedSession.assetId, "synthetic-owner"),
    MediaMalwareDetectedError,
  );
} finally {
  await new Promise<void>((resolve, reject) => infectedScanner.close((error) => (error ? reject(error) : resolve())));
  process.env.MEDIA_SCANNER_URL = scannerUrl;
}
assert.equal(assets.get(infectedSession.assetId)?.status, "rejected");
assert.equal(
  await service.presignMultipartPart(created.assetId, "other-owner", 1, digestHex(probePart)).catch(() => null),
  null,
);

console.log(
  JSON.stringify({
    result: "ok",
    parts: resumed.partCount,
    parallelParts: active.peak,
    interruptedAtPercent: Math.floor((transmitted * 100) / size),
    cleanHash: createHash("sha256").update(clean).digest("hex"),
    negativeScanner: "rejected",
    cors: "passed",
    range: "206",
    privateBucket: "denied",
  }),
);
