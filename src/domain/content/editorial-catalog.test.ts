import assert from "node:assert/strict";
import test from "node:test";
import { editorialCatalog, rankEditorialCandidates } from "./editorial-catalog.js";

const candidate = (overrides: Record<string, unknown> = {}) => ({
  id: "fixture-1",
  title: "Banda emergente presenta su primer disco",
  pillarId: "descubrimientos",
  format: "carrusel",
  summary: "Una noticia documentada desde una fuente oficial.",
  region: "Córdoba",
  genre: "rock",
  scale: "emergente",
  publishedAt: "2026-04-01T12:00:00.000Z",
  sources: [{ name: "Sello", url: "https://label.example/release", kind: "primaria" }],
  verifiedFacts: ["El disco se publica el 1 de abril."],
  visual: {
    kind: "promo-legitima",
    sourceUrl: "https://label.example/artwork",
    rightsNote: "Kit promocional autorizado",
    intactArtwork: true,
  },
  draft: true,
  published: false,
  ...overrides,
});

test("catalog spans varied pillars and keeps formats independent from visual styles", () => {
  assert.ok(editorialCatalog.pillars.length >= 8);
  assert.ok(editorialCatalog.formats.includes("agenda-regional"));
  assert.equal(editorialCatalog.selection.balanceIsSoft, true);
  assert.equal(editorialCatalog.selection.neverPublishSynthetic, true);
});

test("ranking accepts verified regional discovery and rejects stale events and unverifiable claims", () => {
  const now = new Date("2026-04-03T12:00:00.000Z");
  const results = rankEditorialCandidates(
    [
      candidate(),
      candidate({
        id: "old-event",
        pillarId: "cobertura",
        format: "agenda-regional",
        eventAt: "2026-03-01T12:00:00.000Z",
      }),
      candidate({
        id: "weak-source",
        pillarId: "historia",
        format: "archivo",
        sources: [{ name: "Blog", url: "https://blog.example/story", kind: "secundaria" }],
        verifiedFacts: [],
      }),
    ],
    now,
  );
  assert.equal(results.find((item) => item.id === "fixture-1")?.eligible, true);
  assert.equal(results.find((item) => item.id === "old-event")?.eligible, false);
  assert.equal(results.find((item) => item.id === "weak-source")?.eligible, false);
  assert.ok(results[0]!.score >= results[1]!.score);
});
