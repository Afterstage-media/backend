import assert from "node:assert/strict";
import test from "node:test";
import { MemoryEditorialCatalogStore } from "./editorial-catalog-store.js";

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
    sources: [{ name: "Escena local", url: "https://example.org/item", kind: "primaria" as const }],
    verifiedFacts: [],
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
