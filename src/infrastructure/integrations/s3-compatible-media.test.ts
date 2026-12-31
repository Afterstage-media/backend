import assert from "node:assert/strict";
import test from "node:test";
import { S3CompatibleMediaClient } from "./s3-compatible-media.js";

test("firma UploadPart con tamaño exacto y checksum SHA-256", async () => {
  const previous = {
    provider: process.env.MEDIA_STORAGE_PROVIDER,
    endpoint: process.env.MEDIA_S3_ENDPOINT_URL,
    presignEndpoint: process.env.MEDIA_S3_PRESIGN_ENDPOINT_URL,
    bucket: process.env.MEDIA_S3_BUCKET,
    accessKey: process.env.MEDIA_S3_ACCESS_KEY_ID,
    secretKey: process.env.MEDIA_S3_SECRET_ACCESS_KEY,
    publicUrl: process.env.MEDIA_PUBLIC_BASE_URL,
  };
  process.env.MEDIA_STORAGE_PROVIDER = "s3";
  process.env.MEDIA_S3_ENDPOINT_URL = "http://127.0.0.1:9000";
  process.env.MEDIA_S3_PRESIGN_ENDPOINT_URL = "https://upload.example.test";
  process.env.MEDIA_S3_BUCKET = "afterstage-test";
  process.env.MEDIA_S3_ACCESS_KEY_ID = "synthetic-access-key";
  process.env.MEDIA_S3_SECRET_ACCESS_KEY = "synthetic-secret-key";
  process.env.MEDIA_PUBLIC_BASE_URL = "https://media.example.test";
  try {
    const client = new S3CompatibleMediaClient();
    const checksum = "a".repeat(64);
    const signed = await client.presignMultipartPart({
      key: "private/quarantine/owner/month/content/asset",
      uploadId: "synthetic-upload-id",
      partNumber: 2,
      size: 6 * 1024 * 1024,
      sha256: checksum,
    });
    const url = new URL(signed.url);
    assert.equal(url.origin, "https://upload.example.test");
    assert.equal(url.searchParams.get("partNumber"), "2");
    assert.equal(url.searchParams.get("uploadId"), "synthetic-upload-id");
    assert.match(decodeURIComponent(url.searchParams.get("X-Amz-SignedHeaders") ?? ""), /content-length/);
    assert.match(decodeURIComponent(url.searchParams.get("X-Amz-SignedHeaders") ?? ""), /x-amz-checksum-sha256/);
    assert.equal(signed.headers["x-amz-checksum-sha256"], Buffer.from(checksum, "hex").toString("base64"));
    assert.equal(signed.expiresAt > Math.floor(Date.now() / 1000), true);
    await assert.rejects(() =>
      client.presignMultipartPart({
        key: "private/quarantine/owner/month/content/asset",
        uploadId: "synthetic-upload-id",
        partNumber: 2,
        size: 6 * 1024 * 1024,
        sha256: "invalid",
      }),
    );
  } finally {
    const entries: Record<string, string | undefined> = {
      MEDIA_STORAGE_PROVIDER: previous.provider,
      MEDIA_S3_ENDPOINT_URL: previous.endpoint,
      MEDIA_S3_PRESIGN_ENDPOINT_URL: previous.presignEndpoint,
      MEDIA_S3_BUCKET: previous.bucket,
      MEDIA_S3_ACCESS_KEY_ID: previous.accessKey,
      MEDIA_S3_SECRET_ACCESS_KEY: previous.secretKey,
      MEDIA_PUBLIC_BASE_URL: previous.publicUrl,
    };
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
