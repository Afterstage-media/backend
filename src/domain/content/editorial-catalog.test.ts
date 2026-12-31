import assert from "node:assert/strict";
import test from "node:test";
import { editorialCandidatePieceContract, editorialCatalog, rankEditorialCandidates } from "./editorial-catalog.js";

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
  sources: [{ name: "Sello", url: "https://label.example/release", kind: "primaria", reliable: true }],
  verifiedFacts: ["El disco se publica el 1 de abril."],
  visual: {
    kind: "promo-legitima",
    sourceUrl: "https://label.example/artwork",
    rightsNote: "Kit promocional autorizado",
    credit: "Cortesía de la banda",
    rightsBasis: "artist-provided",
    correspondence: {
      matchesTopic: true,
      identity: "Banda fixture",
      context: "Portada del disco",
      qualityScore: 4,
      reviewedAt: "2026-04-02T12:00:00.000Z",
    },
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

test("maps radar candidates to the analytics metadata contract used by pieces", () => {
  const piece = editorialCandidatePieceContract({
    id: "radar-42",
    title: "Artista regional presenta un disco",
    pillarId: "descubrimientos",
    format: "carrusel",
    summary: "",
    region: "Rosario",
    genre: "indie",
    scale: "regional",
    evergreen: false,
    sources: [{ name: "Fuente", url: "https://source.example/story", kind: "secundaria", reliable: true }],
    verifiedFacts: ["Dato contrastado"],
    visual: { kind: "sin-visual", intactArtwork: false },
    draft: true,
    published: false,
  });
  assert.equal(piece.type, "carousel");
  assert.deepEqual(piece.editorialMetadata, {
    candidateId: "radar-42",
    pillar: "descubrimientos",
    topic: "Artista regional presenta un disco",
    city: "Rosario",
  });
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
        sources: [{ name: "Blog", url: "https://blog.example/story", kind: "secundaria", reliable: false }],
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

test("keeps revalidated evergreen discovery eligible and does not privilege official visual sources", () => {
  const now = new Date("2026-04-03T12:00:00.000Z");
  const evergreen = candidate({
    id: "evergreen-record",
    title: "Una historia detrás de un disco",
    pillarId: "historia",
    format: "archivo",
    evergreen: true,
    publishedAt: undefined,
    revalidatedAt: now.toISOString(),
    sources: [{ name: "Archivo cultural", url: "https://archive.example/album", kind: "secundaria", reliable: true }],
    visual: {
      kind: "archivo-licenciado",
      sourceUrl: "https://photographer.example/image",
      rightsNote: "Licencia editorial vigente",
      credit: "Nombre provisto por la licencia",
      rightsBasis: "licensed",
      correspondence: {
        matchesTopic: true,
        identity: "Artista del disco",
        context: "Imagen de época pertinente",
        qualityScore: 4,
        reviewedAt: now.toISOString(),
      },
      intactArtwork: false,
    },
  });
  const stale = { ...evergreen, id: "stale-evergreen", revalidatedAt: "2025-12-01T00:00:00.000Z" };
  const ranked = rankEditorialCandidates([evergreen, stale], now);
  assert.equal(ranked.find((item) => item.id === "evergreen-record")?.eligible, true);
  assert.equal(ranked.find((item) => item.id === "stale-evergreen")?.eligible, false);
});
