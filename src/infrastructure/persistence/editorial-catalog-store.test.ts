import assert from "node:assert/strict";
import test from "node:test";
import { MemoryEditorialCatalogStore } from "./editorial-catalog-store.js";
import { EditorialRadar } from "../../application/editorial-radar.js";

test("persists feed configuration and deduplicates radar candidates by stable ID", async () => {
  const store = new MemoryEditorialCatalogStore();
  await store.saveFeed({
    id: "arg-indie",
    pillarId: "descubrimientos",
    name: "Escena local",
    url: "https://example.org/feed.xml",
    enabled: true,
    maxItems: 5,
    region: "Santa Fe",
    genre: "indie",
  });
  assert.equal((await store.get()).feeds[0]?.region, "Santa Fe");
  const candidate = {
    id: "arg-indie:item1",
    title: "Lanzamiento",
    pillarId: "descubrimientos",
    format: "nota" as const,
    summary: "",
    region: "Santa Fe",
    genre: "indie",
    scale: "emergente" as const,
    sources: [{ name: "Escena local", url: "https://example.org/item", kind: "primaria" as const, reliable: false }],
    verifiedFacts: [],
    evergreen: false,
    visual: { kind: "sin-visual" as const, intactArtwork: false },
    draft: true,
    published: false,
  };
  await store.saveCandidates([candidate, { ...candidate, title: "Actualización" }]);
  assert.equal((await store.listCandidates()).length, 1);
  assert.equal((await store.listCandidates())[0]?.title, "Actualización");
  assert.equal(await store.removeFeed("arg-indie"), true);
  assert.deepEqual((await store.get()).feeds, []);
});

test("evergreen bank saves only verified and currently revalidated material", async () => {
  const store = new MemoryEditorialCatalogStore();
  const radar = new EditorialRadar(store);
  const candidate = {
    id: "evergreen-bank-1",
    title: "Un disco y su contexto",
    pillarId: "historia",
    format: "archivo" as const,
    summary: "Contexto documentado.",
    region: "Argentina",
    genre: "rock",
    scale: "independiente" as const,
    evergreen: true,
    revalidatedAt: "2026-04-03T12:00:00.000Z",
    sources: [{ name: "Archivo", url: "https://archive.example/item", kind: "secundaria" as const, reliable: true }],
    verifiedFacts: ["Dato contrastado."],
    visual: { kind: "sin-visual" as const, intactArtwork: false },
    draft: true,
    published: false,
  };
  const saved = await radar.addEvergreen(candidate, new Date("2026-04-03T12:00:00.000Z"));
  assert.equal(saved.saved, true);
  assert.equal((await radar.list()).candidates.length, 1);
  await assert.rejects(
    () =>
      radar.addEvergreen(
        { ...candidate, id: "stale", revalidatedAt: "2025-12-01T00:00:00.000Z" },
        new Date("2026-04-03T12:00:00.000Z"),
      ),
    /revalidación/,
  );
});
