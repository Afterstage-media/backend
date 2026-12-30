import assert from "node:assert/strict";
import test from "node:test";
import { MediaGatewayClient } from "./media-storage.js";

test("el cliente del gateway envía la reserva Mongo y construye la URL pública", async () => {
  const previous = {
    url: process.env.MEDIA_GATEWAY_URL,
    token: process.env.MEDIA_GATEWAY_SERVICE_TOKEN,
    publicUrl: process.env.MEDIA_PUBLIC_BASE_URL,
    fetch: globalThis.fetch,
  };
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  process.env.MEDIA_GATEWAY_URL = "https://storage.example";
  process.env.MEDIA_GATEWAY_SERVICE_TOKEN = "service-token";
  process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example";
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return new Response(
      JSON.stringify({
        uploadUrl: "https://storage.example/v1/uploads/grant",
        key: "public/2026-10/note/photo.webp",
        expiresAt: 123,
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const client = new MediaGatewayClient();
    const grant = await client.createGrant({
      key: "public/2026-10/note/photo.webp",
      contentType: "image/webp",
      size: 1024,
      quota: {
        reservationId: "mongo-reservation-1",
        totalBytesAfterReservation: 1024,
        monthlyBytesAfterReservation: 1024,
      },
    });
    assert.equal(grant.expiresAt, 123);
    assert.equal(
      client.publicUrl("public/2026-10/note/photo.webp"),
      "https://media.example/media/public/2026-10/note/photo.webp",
    );
    assert.equal(requests[0]?.url, "https://storage.example/v1/upload-grants");
    assert.equal(new Headers(requests[0]?.init?.headers).get("Authorization"), "Bearer service-token");
    assert.match(String(requests[0]?.init?.body), /mongo-reservation-1/);
  } finally {
    if (previous.url === undefined) delete process.env.MEDIA_GATEWAY_URL;
    else process.env.MEDIA_GATEWAY_URL = previous.url;
    if (previous.token === undefined) delete process.env.MEDIA_GATEWAY_SERVICE_TOKEN;
    else process.env.MEDIA_GATEWAY_SERVICE_TOKEN = previous.token;
    if (previous.publicUrl === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
    else process.env.MEDIA_PUBLIC_BASE_URL = previous.publicUrl;
    globalThis.fetch = previous.fetch;
  }
});

test("el multipart permanece en cuarentena si falta escáner y reanuda después de CLEAN", async () => {
  const { MediaAssetService, MediaScannerUnavailableError } = await import("./media-storage.js");
  const previous = {
    url: process.env.MEDIA_GATEWAY_URL,
    token: process.env.MEDIA_GATEWAY_SERVICE_TOKEN,
    publicUrl: process.env.MEDIA_PUBLIC_BASE_URL,
    scannerUrl: process.env.MEDIA_SCANNER_URL,
    scannerToken: process.env.MEDIA_SCANNER_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.MEDIA_GATEWAY_URL = "https://storage.example";
  process.env.MEDIA_GATEWAY_SERVICE_TOKEN = "service-token";
  process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example";
  delete process.env.MEDIA_SCANNER_URL;
  delete process.env.MEDIA_SCANNER_TOKEN;
  const asset = {
    _id: "asset-1",
    reservationId: "r1",
    requestedContentId: "content-1",
    contentId: null,
    key: "private/quarantine/user-1/2026-10/content-1/asset-1",
    contentType: "video/mp4",
    sizeBytes: 12,
    monthKey: "2026-10",
    status: "pending",
    createdAt: "",
    updatedAt: "",
    expiresAt: null,
    deleteAfter: null,
    uploadedAt: null,
    linkedAt: null,
    deletedAt: null,
    lastError: null,
    ownerId: "user-1",
    idempotencyKey: "idem-1",
    uploadId: "upload-1",
  } as const;
  let status = "pending";
  let promoted = false;
  const store = {
    getOwned: async (id: string, ownerId: string) =>
      id === asset._id && ownerId === "user-1" ? { ...asset, status } : undefined,
    markQuarantined: async () => {
      status = "quarantined";
      return { ...asset, status };
    },
    claimScan: async () => {
      status = "scanning";
      return { ...asset, status };
    },
    failScan: async () => {
      status = "quarantined";
    },
    markPromotedClean: async (_id: string, _owner: string, key: string) => {
      status = "uploaded";
      return { ...asset, key, status, scanStatus: "clean" };
    },
    finishCleanScan: async (_id: string, _owner: string, key: string) => {
      status = "uploaded";
      return { ...asset, key, status, scanStatus: "clean" };
    },
  };
  const gateway = {
    configured: true,
    publicUrl: (key: string) => `https://media.example/media/${key}`,
    renewMultipart: async () => ({ grant: "grant" }),
    completeMultipart: async () => ({ status: "quarantined", size: 12, key: asset.key }),
    readQuarantine: async () => new Response(new Uint8Array(12), { status: 200 }),
    promoteQuarantine: async () => {
      promoted = true;
      return { key: "public/2026-10/content-1/asset.mp4" };
    },
  };
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ result: "clean", bytesScanned: 12, sha256: "a".repeat(64) }), { status: 200 });
  try {
    const service = new MediaAssetService(store as never, gateway as never);
    await assert.rejects(() => service.completeMultipartUpload(asset._id, "user-1"), MediaScannerUnavailableError);
    assert.equal(status, "quarantined");
    assert.equal(promoted, false);
    await assert.rejects(() => service.completeMultipartUpload(asset._id, "other-user"));
    process.env.MEDIA_SCANNER_URL = "https://scanner.example/scan";
    process.env.MEDIA_SCANNER_TOKEN = "scanner-token";
    const completed = await service.completeMultipartUpload(asset._id, "user-1");
    assert.equal(completed.key, "public/2026-10/content-1/asset.mp4");
    assert.equal(status, "uploaded");
    assert.equal(promoted, true);
  } finally {
    for (const [key, value] of Object.entries({
      MEDIA_GATEWAY_URL: previous.url,
      MEDIA_GATEWAY_SERVICE_TOKEN: previous.token,
      MEDIA_PUBLIC_BASE_URL: previous.publicUrl,
      MEDIA_SCANNER_URL: previous.scannerUrl,
      MEDIA_SCANNER_TOKEN: previous.scannerToken,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
  }
});

test("un multipart limpio ya promovido repara Mongo sin volver a escanear", async () => {
  const { MediaAssetService } = await import("./media-storage.js");
  const previous = {
    url: process.env.MEDIA_GATEWAY_URL,
    token: process.env.MEDIA_GATEWAY_SERVICE_TOKEN,
    publicUrl: process.env.MEDIA_PUBLIC_BASE_URL,
  };
  process.env.MEDIA_GATEWAY_URL = "https://storage.example";
  process.env.MEDIA_GATEWAY_SERVICE_TOKEN = "service-token";
  process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example";
  const asset = {
    _id: "asset-2",
    reservationId: "r2",
    requestedContentId: "content-2",
    contentId: null,
    key: "private/key",
    contentType: "video/mp4",
    sizeBytes: 12,
    monthKey: "2026-10",
    status: "quarantined",
    createdAt: "",
    updatedAt: "",
    expiresAt: null,
    deleteAfter: null,
    uploadedAt: null,
    linkedAt: null,
    deletedAt: null,
    lastError: null,
    ownerId: "user-2",
    uploadId: "upload-2",
  } as const;
  const gateway = {
    configured: true,
    publicUrl: (key: string) => `https://media.example/media/${key}`,
    renewMultipart: async () => ({ grant: "grant" }),
    completeMultipart: async () => ({ status: "clean", size: 12, key: "public/restored.mp4" }),
  };
  let repaired = false;
  const store = {
    getOwned: async () => asset,
    markPromotedClean: async (_id: string, _owner: string, key: string) => {
      repaired = true;
      return { ...asset, status: "uploaded", key, scanStatus: "clean" };
    },
  };
  try {
    const response = await new MediaAssetService(store as never, gateway as never).completeMultipartUpload(
      asset._id,
      "user-2",
    );
    assert.equal(response.key, "public/restored.mp4");
    assert.equal(repaired, true);
  } finally {
    if (previous.url === undefined) delete process.env.MEDIA_GATEWAY_URL;
    else process.env.MEDIA_GATEWAY_URL = previous.url;
    if (previous.token === undefined) delete process.env.MEDIA_GATEWAY_SERVICE_TOKEN;
    else process.env.MEDIA_GATEWAY_SERVICE_TOKEN = previous.token;
    if (previous.publicUrl === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
    else process.env.MEDIA_PUBLIC_BASE_URL = previous.publicUrl;
  }
});
