import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  discoverEditorialPressVisual,
  getCzPressKit,
  selectCzPressImage,
  findEditorialPressImage,
  editorialPressImagePolicies,
} from "./editorial-press-images.js";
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

test("conserva una segunda imagen original solo cuando su archivo es distinto", async () => {
  const originalOne = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#7a35ff" } })
    .png()
    .toBuffer();
  const originalTwo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#ff357a" } })
    .png()
    .toBuffer();
  const secondItem = { ...item, id: "news-id-2", url: "https://press.example/news/2" };
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === item.url) {
      return new Response(
        '<meta property="og:image" content="https://images.example/press-1.jpg"><meta property="og:image:credit" content="Label Press"><meta property="og:image:alt" content="La banda en la primera foto.">',
        { headers: { "content-type": "text/html" } },
      );
    }
    if (url === secondItem.url) {
      return new Response(
        '<meta property="og:image" content="https://images.example/press-2.jpg"><meta property="og:image:credit" content="Label Press"><meta property="og:image:alt" content="La banda en la segunda foto.">',
        { headers: { "content-type": "text/html" } },
      );
    }
    if (url.endsWith("press-1.jpg")) return new Response(originalOne, { headers: { "content-type": "image/png" } });
    return new Response(originalTwo, { headers: { "content-type": "image/png" } });
  };
  const visual = await discoverEditorialPressVisual([item, secondItem], "Novedad", {
    policies: [policy],
    fetcher,
    verifyPublicUrl: async () => undefined,
  });
  assert.equal(visual.photo?.imageUrl, "https://images.example/press-1.jpg");
  assert.equal(visual.additionalPhotos?.length, 1);
  assert.equal(visual.additionalPhotos?.[0]?.imageUrl, "https://images.example/press-2.jpg");
  assert.equal(visual.additionalPhotos?.[0]?.altText, "La banda en la segunda foto.");
  assert.equal(visual.additionalPhotos?.[0]?.photoRights.evidenceUrl, secondItem.url);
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

const czItem = {
  ...item,
  url: "https://czcomunicacion.com/comunicados/duki-otra-noche-en-argentina",
  title: "Duki presenta Otra Noche en Argentina: gira 2027",
};
const folder = "https://drive.google.com/drive/folders/1zUoEP1vrZ2cLbDKsAUycIyBGkZKHUe8A";
const kitHtml = `<div itemprop="articleBody"><p><a href="${folder}?usp=sharing"><strong>DESCARGÁ MATERIAL DE PRENSA ACÁ</strong></a></p></div>`;
const approvedCzPolicy: EditorialPressImagePolicy = {
  ...policy,
  sourceHosts: ["czcomunicacion.com"],
  imageHosts: ["drive.google.com"],
  allowedUses: ["instagram", "adaptation"],
};
const artwork = {
  id: "duki-tour-poster-id",
  name: "Afiche Duki Otra Noche Argentina 2027.png",
  description: "Crédito: Dale Play Live",
  mimeType: "image/png" as const,
};
const czOptions = { verifyPublicUrl: async () => undefined };

test("detecta kit oficial sin políticas ni credenciales, sin descargar nada", async () => {
  const fetcher: typeof fetch = async (input) => {
    assert.equal(String(input), czItem.url);
    return new Response(kitHtml, { headers: { "content-type": "text/html" } });
  };
  const visual = await discoverEditorialPressVisual([czItem], czItem.title, {
    ...czOptions,
    policies: [],
    driveKey: "",
    fetcher,
  });
  assert.deepEqual(visual, { photo: null, pressKitUrl: folder });
});

test("ignora enlaces que no son de prensa, no son de Drive o resultan ambiguos", () => {
  assert.equal(getCzPressKit(kitHtml.replace("drive.google.com", "drive.google.com.invalid")), null);
  assert.equal(getCzPressKit(kitHtml.replace("MATERIAL DE PRENSA", "ENTRADAS")), null);
  assert.equal(getCzPressKit(kitHtml.replace("itemprop", "data-any")), null);
  assert.equal(getCzPressKit('<div itemprop="articleBody"></div>' + kitHtml), null);
  assert.equal(
    getCzPressKit(kitHtml.replace("</div>", kitHtml.replace(/1zUo\w+/, "otro-kit-correcto") + "</div>")),
    null,
  );
});

test("elige el afiche del anuncio, no una foto genérica, otra ciudad ni una edición vieja", () => {
  const possible = [
    { ...artwork, name: "Afiche Duki Otra Noche 2024.png" },
    { ...artwork, name: "Afiche Duki Otra Noche Rosario 2027.png" },
    { ...artwork, name: "Foto Duki Otra Noche.png" },
    { ...artwork, name: "Afiche.png" },
    artwork,
  ];
  assert.equal(selectCzPressImage(possible, czItem.title, czItem.title), artwork);
  assert.equal(
    selectCzPressImage([artwork, { ...artwork, id: "other-poster-id" }], czItem.title, czItem.title),
    undefined,
  );
});

test("el kit sugiere un enlace, pero no baja el archivo sin permiso de adaptación", async () => {
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input) === czItem.url) return new Response(kitHtml, { headers: { "content-type": "text/html" } });
    const url = new URL(String(input));
    assert.equal(url.hostname, "www.googleapis.com");
    assert.equal(url.pathname, "/drive/v3/files");
    assert.equal(new Headers(init?.headers).get("X-Goog-Api-Key"), "test-only");
    assert.equal(url.searchParams.has("key"), false);
    return Response.json({ files: [artwork] });
  };
  const visual = await discoverEditorialPressVisual([czItem], czItem.title, {
    ...czOptions,
    policies: [{ ...approvedCzPolicy, allowedUses: ["instagram"] }],
    driveKey: "test-only",
    fetcher,
  });
  assert.deepEqual(visual, {
    photo: null,
    pressKitUrl: folder,
    suggestedImageUrl: "https://drive.google.com/file/d/duki-tour-poster-id/view",
  });
});

test("descarga el original con crédito solo con política explícita y conserva evidencia del anuncio", async () => {
  const bytes = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#8a44ff" } })
    .png()
    .toBuffer();
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    seen.push(url.pathname);
    assert.equal(init?.redirect, "error");
    if (url.href === czItem.url) return new Response(kitHtml, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/drive/v3/files") return Response.json({ files: [artwork] });
    assert.equal(url.hostname, "www.googleapis.com");
    assert.equal(url.searchParams.get("alt"), "media");
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  };
  const visual = await discoverEditorialPressVisual([czItem], czItem.title, {
    ...czOptions,
    policies: [approvedCzPolicy],
    driveKey: "test-only",
    fetcher,
  });
  assert.equal(visual.pressKitUrl, folder);
  assert.equal(visual.photo?.credit, "Dale Play Live");
  assert.equal(visual.photo?.photoRights.evidenceUrl, czItem.url);
  assert.deepEqual(seen, [
    "/comunicados/duki-otra-noche-en-argentina",
    "/drive/v3/files",
    "/drive/v3/files/duki-tour-poster-id",
  ]);
});

test("solo identifica una grilla oficial con crédito explícito", async () => {
  const { officialGridImage } = await import("./editorial-press-images.js");
  assert.equal(officialGridImage('<img src="/x.jpg" alt="Grilla oficial">'), null);
  assert.equal(officialGridImage('<img src="/x.jpg" alt="Foto del show" data-credit="Autor">'), null);
  assert.deepEqual(officialGridImage('<img src="/grid.jpg" alt="Grilla oficial" data-credit="Sello">'), {
    url: "/grid.jpg",
    credit: "Sello",
    alt: "Grilla oficial",
  });
});
