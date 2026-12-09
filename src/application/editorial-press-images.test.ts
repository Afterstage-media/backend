import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { findEditorialPressImage, editorialPressImagePolicies } from "./editorial-press-images.js";
import type { EditorialPressImagePolicy } from "./editorial-press-images.js";
import type { ScrapedItem } from "../domain/ai-news/types.js";

const policy: EditorialPressImagePolicy = {
  sourceHosts: ["press.example"],
  imageHosts: ["press.example", "images.example"],
  license: "Written press-image permission",
  licenseVersion: "2026-01",
  licenseUrl: "https://press.example/terms",
  permissionType: "written_permission",
  termsUrl: "https://press.example/terms",
  allowedUses: ["instagram"],
};
const item: ScrapedItem = {
  id: "news-id",
  sourceId: "google-news-rss",
  sourceName: "Press Example",
  topic: "música",
  title: "Novedad",
  url: "https://press.example/news/1",
  summary: "",
  scrapedAt: "2026-12-09T00:00:00.000Z",
};

test("sin una política explícita no descarga ni adjunta imágenes", async () => {
  assert.deepEqual(editorialPressImagePolicies(""), []);
  assert.deepEqual(editorialPressImagePolicies("not-json"), []);
  const photo = await findEditorialPressImage([item], "Novedad", { policies: [] });
  assert.equal(photo, null);
});

test("solo toma og:image de host aprobado y conserva el crédito y la licencia como pendientes", async () => {
  const bytes = await sharp({
    create: { width: 800, height: 600, channels: 3, background: "#8a44ff" },
  })
    .png()
    .toBuffer();
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    if (url === item.url) {
      return new Response(
        '<html><head><meta property="og:image" content="https://images.example/press.jpg"><meta property="og:image:credit" content="Label Press"><meta property="og:image:alt" content="Afiche oficial"></head></html>',
        { headers: { "content-type": "text/html" } },
      );
    }
    assert.equal(url, "https://images.example/press.jpg");
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  };
  const photo = await findEditorialPressImage([item], "Novedad", {
    policies: [policy],
    fetcher,
    verifyPublicUrl: async () => undefined,
    now: () => new Date("2026-12-09T12:00:00.000Z"),
  });
  assert.ok(photo);
  assert.equal(photo.credit, "Label Press");
  assert.equal(photo.altText, "Afiche oficial");
  assert.equal(photo.photoRights.license, policy.license);
  assert.equal(photo.photoRights.evidenceUrl, item.url);
  assert.equal(photo.photoRights.allowedUses.includes("instagram"), true);
  assert.deepEqual(seen, [item.url, "https://images.example/press.jpg"]);
});

test("no usa la imagen si la fuente no declara un crédito", async () => {
  const fetcher: typeof fetch = async () =>
    new Response('<meta property="og:image" content="https://images.example/press.jpg">', {
      headers: { "content-type": "text/html" },
    });
  const photo = await findEditorialPressImage([item], "Novedad", {
    policies: [policy],
    fetcher,
    verifyPublicUrl: async () => undefined,
  });
  assert.equal(photo, null);
});
