import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { fitTextToBox, SocialTemplateRenderer } from "./social-template-renderer.js";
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

test("usa el color foreground de la plantilla para que las láminas oscuras sean legibles", async () => {
  const template = {
    slug: "noticia-musical",
    canvas: { width: 1080, height: 1350 },
    artworkSvg: "",
    visualStyle: {
      palette: { background: "#111114", foreground: "#f4f0e8", accent: "#7b35ff", overlay: "#080808" },
    },
    slides: [{ titleField: "headline", bodyField: "summary", background: "#111114", accent: "#7b35ff" }],
  } as any;
  const [rendered] = await new SocialTemplateRenderer().render(
    template,
    { title: "Prueba de legibilidad", assets: [] } as any,
    { headline: "La fecha", summary: "Una línea de contexto." },
  );
  assert.ok(rendered);
  const { data, info } = await sharp(rendered.buffer).raw().toBuffer({ resolveWithObject: true });
  const brightTextPixels = [];
  for (let y = 280; y < 410; y++) {
    for (let x = 80; x < 760; x++) {
      const offset = (y * info.width + x) * info.channels;
      if (data[offset]! > 210 && data[offset + 1]! > 205 && data[offset + 2]! > 195) brightTextPixels.push(1);
    }
  }
  assert.ok(
    brightTextPixels.length > 100,
    `el titular debería contrastar con el fondo carbón (${brightTextPixels.length})`,
  );
});

test("ajusta por ancho medido el titular largo y conserva palabras extensas y acentos", async () => {
  const headline = "Alta Suciedad: 30 años en 2027, homenaje superextraordinariamentecelebrable";
  const layout = await fitTextToBox(headline, 920, 542, 76, 48);
  assert.ok(layout.lines.length <= layout.maxLines);
  assert.ok(layout.widths.every((width) => width <= 920));
  assert.equal(layout.lines.join("").replace(/\s/g, ""), headline.replace(/\s/g, ""));
  const template = {
    slug: "noticia-musical",
    canvas: { width: 1080, height: 1350 },
    artworkSvg: "",
    visualStyle: {
      palette: { background: "#111114", foreground: "#f4f0e8", accent: "#7b35ff", overlay: "#080808" },
    },
    slides: [{ titleField: "headline", bodyField: "summary", background: "#111114", accent: "#7b35ff" }],
  } as any;
  const [rendered] = await new SocialTemplateRenderer().render(template, { title: headline, assets: [] } as any, {
    headline,
    summary: "Un contexto breve y verificado.",
  });
  assert.ok(rendered);
  const metadata = await sharp(rendered.buffer).metadata();
  assert.equal(metadata.width, 1080);
  assert.equal(metadata.height, 1350);
  assert.equal(metadata.format, "png");
});

test("renderiza noticia story con foto a sangre, canvas 9:16 y paleta oscura", async (context) => {
  const previousFetch = globalThis.fetch;
  const previousBase = process.env.MEDIA_PUBLIC_BASE_URL;
  process.env.MEDIA_PUBLIC_BASE_URL = "https://afterstage.test/media";
  const portrait = await sharp({
    create: { width: 720, height: 1280, channels: 3, background: "#d12a4b" },
  })
    .png()
    .toBuffer();
  globalThis.fetch = (async () =>
    new Response(portrait, {
      headers: { "content-type": "image/png", "content-length": String(portrait.length) },
    })) as typeof fetch;
  context.after(() => {
    globalThis.fetch = previousFetch;
    if (previousBase === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
    else process.env.MEDIA_PUBLIC_BASE_URL = previousBase;
  });
  const template = {
    slug: "noticia-musical-historia",
    outputType: "story",
    artworkSvg: "",
    canvas: { width: 1080, height: 1920 },
    visualStyle: {
      layout: "photo-overlay",
      coverEyebrow: "AFTERSTAGE · FIXTURE BRAND",
      palette: { background: "#111114", foreground: "#f4f0e8", accent: "#7b35ff", overlay: "#080808" },
    },
    slides: [
      {
        eyebrow: "NOVEDAD MUSICAL",
        titleField: "headline",
        bodyField: "body",
        background: "#111114",
        accent: "#7b35ff",
      },
    ],
  } as any;
  const item = {
    title: "Una noticia musical",
    photographer: "Foto Fixture",
    assets: [{ url: "https://afterstage.test/media/portrait.png", mediaType: "image", altText: "Retrato de fixture" }],
  } as any;
  const [rendered] = await new SocialTemplateRenderer().render(template, item, {
    headline:
      "Banda Aurora confirma una edición especial de su nuevo disco para celebrar una década de carrera musical",
    body: "La banda confirmó que el lanzamiento será el 7 de marzo e incluirá canciones nuevas, material de archivo y una edición física especial para sus seguidores.",
    source: "Comunicado oficial de Banda Aurora publicado por su sello discográfico el 7 de enero.",
  });
  assert.ok(rendered);
  const metadata = await sharp(rendered.buffer).metadata();
  assert.equal(metadata.width, 1080);
  assert.equal(metadata.height, 1920);
  const { data, info } = await sharp(rendered.buffer).raw().toBuffer({ resolveWithObject: true });
  const photoColorAtTop = data.slice(
    (300 * info.width + 540) * info.channels,
    (300 * info.width + 540) * info.channels + 3,
  );
  const photoColorAtMiddle = data.slice(
    (900 * info.width + 540) * info.channels,
    (900 * info.width + 540) * info.channels + 3,
  );
  assert.ok(photoColorAtTop[0]! > 150 && photoColorAtTop[1]! < 80, "la foto debe llenar la zona superior");
  assert.ok(photoColorAtMiddle[0]! > 100 && photoColorAtMiddle[1]! < 100, "la foto debe seguir visible al centro");
  assert.equal(rendered.credit, "Foto Fixture");
  const brightCopyPixels = [];
  for (let y = 1050; y < 1740; y++) {
    for (let x = 70; x < 1010; x++) {
      const offset = (y * info.width + x) * info.channels;
      if (data[offset]! > 210 && data[offset + 1]! > 205 && data[offset + 2]! > 195) brightCopyPixels.push(1);
    }
  }
  assert.ok(
    brightCopyPixels.length > 500,
    "titular, contexto, fuente y crédito deben quedar legibles en el área segura",
  );
  let brandPixels = 0;
  let accentPixels = 0;
  for (let y = 260; y < 405; y++) {
    for (let x = 70; x < 760; x++) {
      const offset = (y * info.width + x) * info.channels;
      if (data[offset]! > 210 && data[offset + 1]! > 205 && data[offset + 2]! > 195) brandPixels++;
      if (data[offset]! > 80 && data[offset + 1]! < 110 && data[offset + 2]! > 180) accentPixels++;
    }
  }
  assert.ok(brandPixels > 250, "el wordmark de estilo queda legible dentro del margen superior seguro");
  assert.ok(accentPixels > 100, "el acento violeta de marca aparece junto al wordmark");
  await assert.rejects(
    () =>
      new SocialTemplateRenderer().render(template, item, {
        headline: "Titular con fuente ausente",
        body: "Contexto",
      }),
    /Completá la fuente para que aparezca en la historia/,
  );
});
