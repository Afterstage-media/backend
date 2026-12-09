import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { SocialTemplateRenderer } from "./social-template-renderer.js";
import type { EditorialPressImage } from "./editorial-press-image.js";

const photo: EditorialPressImage = {
  buffer: Buffer.alloc(0),
  sourcePageUrl: "https://press.example/news",
  imageUrl: "https://images.example/press.jpg",
  altText: "Afiche oficial",
  credit: "Label Press",
  photoRights: {
    review: { status: "pending" },
    sourceUrl: "https://images.example/press.jpg",
    creator: "Label Press",
    license: "Permiso escrito para prensa",
    licenseVersion: "2026-01",
    licenseUrl: "https://press.example/terms",
    permissionType: "written_permission",
    termsUrl: "https://press.example/terms",
    evidenceUrl: "https://press.example/news",
    evidenceCheckedAt: "2026-12-09T12:00:00.000Z",
    allowedUses: ["instagram"],
    subjectContext: "Novedad musical",
    contextType: "artist_or_subject",
    documentaryPhotograph: false,
  },
};

test("el afiche editorial conserva el formato 4:5 y el crédito del original", async () => {
  photo.buffer = await sharp({
    create: { width: 800, height: 1000, channels: 3, background: "#7137ff" },
  })
    .png()
    .toBuffer();
  const [rendered] = await new SocialTemplateRenderer().renderEditorialPressPoster(
    "Una noticia musical",
    "Contexto verificado para el post.",
    photo,
  );
  assert.ok(rendered);
  const metadata = await sharp(rendered.buffer).metadata();
  assert.equal(metadata.width, 1080);
  assert.equal(metadata.height, 1350);
  assert.equal(metadata.format, "jpeg");
  assert.equal(rendered.credit, "Label Press");
  assert.equal(rendered.photoRights?.license, "Permiso escrito para prensa");
});
