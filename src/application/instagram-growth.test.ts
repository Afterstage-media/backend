import test from "node:test";
import assert from "node:assert/strict";
import type { ContentItem, InstagramMetrics } from "../domain/content/types.js";
import { publicationRevisionFor } from "../domain/content/publication-events.js";
import { analyzeInstagramGrowth, nextInstagramObservationDue } from "./instagram-growth.js";

const hour = 3_600_000;
const now = Date.parse("2026-12-20T12:00:00Z");
const date = (time: number) => new Date(time).toISOString();
const metrics = (time: number, observed: InstagramMetrics["observed"] = ["reach"]): InstagramMetrics => ({
  likes: 0,
  comments: 0,
  saves: 0,
  shares: 0,
  reach: 10,
  impressions: 0,
  plays: 0,
  totalInteractions: 0,
  fetchedAt: date(time),
  observed,
});
const item = (id: string, age: number, type: ContentItem["type"] = "post"): ContentItem =>
  ({
    id,
    title: id,
    type,
    status: "published",
    publishedAt: date(now - age * hour),
    remoteIds: { instagram: "ig-" + id },
  }) as ContentItem;
const observe = (post: ContentItem, age: number, observed?: InstagramMetrics["observed"]) => {
  const value = metrics(Date.parse(post.publishedAt!) + age * hour, observed);
  post.instagramMetricObservations = [
    ...(post.instagramMetricObservations ?? []),
    { mediaId: post.remoteIds.instagram!, publishedAt: post.publishedAt!, metrics: value },
  ];
  post.instagramMetrics = value;
};

test("compara el mismo formato y edad, conserva ceros y excluye ausentes", () => {
  const a = item("a", 30),
    b = item("b", 30),
    c = item("c", 30, "reel");
  observe(a, 2, ["reach", "shares"]);
  observe(b, 2, ["reach"]);
  observe(c, 24, ["reach"]);
  const result = analyzeInstagramGrowth([a, b, c], [], { days: 7, limit: 1 }, now);
  assert.equal(result.total, 3);
  assert.equal(result.items.length, 1);
  const group = result.aggregates.find((entry) => entry.format === "post" && entry.window === "2h")!;
  assert.deepEqual(group.metrics.reach, { samples: 2, sum: 20, mean: 10 });
  assert.deepEqual(group.metrics.shares, { samples: 1, sum: 0, mean: 0 });
  assert.deepEqual(group.metrics.saves, { samples: 0, sum: null, mean: null });
  assert.equal(result.followers.changes[0]!.net, null);
});

test("usa tiempos reales, evita mezclar medios recompartidos y no inventa ventanas", () => {
  const post = item("a", 200);
  observe(post, 2);
  observe(post, 24);
  post.remoteIds.instagram = "new";
  post.instagramMediaPublishedAt = date(now - 2 * hour);
  post.instagramMetrics = null;
  assert.equal(nextInstagramObservationDue(post, now), true);
  const result = analyzeInstagramGrowth([post], [], { days: 7, limit: 10 }, now);
  assert.equal(result.items[0]!.windows[0]!.metrics, null);
  assert.equal(result.items[0]!.latest, null);
});

test("programa lecturas por edad y respeta la expiración de historias", () => {
  const post = item("a", 2);
  assert.equal(nextInstagramObservationDue(post, now), true);
  observe(post, 2);
  assert.equal(nextInstagramObservationDue(post, now), false);
  assert.equal(nextInstagramObservationDue(post, now + 22 * hour), true);
  const story = item("story", 21, "story");
  observe(story, 2);
  assert.equal(nextInstagramObservationDue(story, now), true);
  assert.equal(nextInstagramObservationDue(story, now + 4 * hour), false);
  const result = analyzeInstagramGrowth([story], [], { days: 7, limit: 10 }, now);
  assert.equal(result.items[0]!.windows.length, 2);
});

test("calcula variación neta sólo con lecturas frescas de la misma cuenta", () => {
  const accounts = [
    { accountId: "a", followers: 100, fetchedAt: date(now) },
    { accountId: "a", followers: 95, fetchedAt: date(now - 24 * hour) },
    { accountId: "b", followers: 80, fetchedAt: date(now - 168 * hour) },
  ];
  const result = analyzeInstagramGrowth([], accounts, { days: 7, limit: 10 }, now);
  assert.equal(result.followers.count, 100);
  assert.equal(result.followers.changes[0]!.net, 5);
  assert.equal(result.followers.changes[1]!.net, null);
  assert.equal(analyzeInstagramGrowth([], accounts, { days: 7, limit: 10 }, now + 3 * hour).followers.count, null);
});

test("aprovecha la lectura anterior observada y descarta campos sin observed", () => {
  const post = item("legacy", 24);
  post.instagramMetrics = metrics(now, ["reach"]);
  const result = analyzeInstagramGrowth([post], [], { days: 7, limit: 10 }, now);
  assert.equal(result.items[0]!.windows[1]!.metrics!.reach, 10);
  assert.equal(result.items[0]!.windows[1]!.metrics!.comments, null);
  post.instagramMetrics = { ...metrics(now), observed: undefined };
  assert.equal(analyzeInstagramGrowth([post], [], { days: 7, limit: 10 }, now).items[0]!.windows[1]!.metrics, null);
});

test("construye cohortes editoriales sintéticas sin convertir métricas ausentes en cero", () => {
  const first = item("cohort-a", 30);
  first.editorialMetadata = { pillar: "agenda útil", city: "Ciudad A", dayType: "normal", hypothesis: "H1" };
  const second = item("cohort-b", 30);
  second.editorialMetadata = { pillar: "agenda útil", city: "Ciudad A", dayType: "normal" };
  const removed = item("cohort-removed", 30);
  removed.editorialMetadata = first.editorialMetadata;
  removed.instagramRemoval = {
    status: "removed",
    mediaId: "ig-cohort-removed",
    actorId: "fixture",
    reason: "fixture",
    reportedAt: date(now),
  };
  observe(first, 24, ["reach", "shares"]);
  first.instagramMetrics = { ...first.instagramMetrics!, reach: 100, shares: 5 };
  first.instagramMetricObservations![0]!.metrics = first.instagramMetrics;
  observe(second, 24, ["reach", "saves"]);
  second.instagramMetrics = { ...second.instagramMetrics!, reach: 50, saves: 2 };
  second.instagramMetricObservations![0]!.metrics = second.instagramMetrics;
  observe(removed, 24, ["reach", "shares", "saves"]);
  const result = analyzeInstagramGrowth(
    [first, second, removed],
    [],
    { days: 7, limit: 10, pillar: "agenda útil" },
    now,
  );
  assert.equal(result.total, 3);
  assert.equal(result.items.find((entry) => entry.id === "cohort-removed")!.publicationState, "retired");
  const pillar = result.cohorts.find((entry) => "pillar" in entry && entry.pillar === "agenda útil")!;
  const day = pillar.windows.find((entry) => entry.window === "24h")!;
  assert.equal(day.n, 2);
  assert.equal(day.medianReach, 75);
  assert.equal(day.sharesPer100Reach.n, 1);
  assert.equal(day.sharesPer100Reach.medianPer100Reach, 5);
  assert.equal(day.savesPer100Reach.n, 1);
  assert.equal(day.savesPer100Reach.medianPer100Reach, 4);
});

test("enlaza candidato, reviewer, publicación remota y cohorte story/feed con fixtures", () => {
  const reviewed = item("reviewed-story", 24, "story");
  reviewed.idempotencyKey = "daily-news-story:2026-12-20:slot-1";
  reviewed.channels = ["instagram"];
  reviewed.createdAt = date(now - 26 * hour);
  reviewed.editorialMetadata = {
    candidateId: "candidate-fixture",
    pillar: "actualidad",
    topic: "Fixture tema",
    dayType: "normal",
  };
  reviewed.socialTemplateId = "template-fixture";
  reviewed.socialTemplateVersion = 1;
  reviewed.socialRenderedAt = date(now - 26 * hour);
  reviewed.instagramCopy = "Copy sintético para fixture";
  reviewed.assets = [
    {
      id: "asset-fixture",
      url: "https://fixture.example/image.jpg",
      localPath: "",
      mediaType: "image",
      altText: "Imagen fixture",
      credit: "Fixture",
    },
  ];
  const revision = publicationRevisionFor(reviewed)!;
  reviewed.publicationEvents = [
    {
      id: "event-fixture",
      name: "publication.ready_for_review",
      revision,
      createdAt: date(now - 25 * hour),
      data: { publicationId: reviewed.id, revision },
    },
  ];
  reviewed.editorialAiReview = {
    decision: "rejected",
    revision,
    reason: "Falta corroborar la fecha de publicación.",
    reviewerId: "synthetic-reviewer",
    idempotencyKey: "review-fixture-key",
    reviewedAt: date(now - 24 * hour),
  };
  observe(reviewed, 24, ["reach", "shares"]);
  const result = analyzeInstagramGrowth([reviewed], [], { days: 7, limit: 10, placement: "story" }, now);
  assert.equal(result.items[0]!.candidateId, "candidate-fixture");
  assert.equal(result.items[0]!.remoteMediaId, "ig-reviewed-story");
  assert.equal(result.items[0]!.placement, "story");
  assert.equal(result.items[0]!.editorialReview!.isCurrent, true);
  assert.equal(result.items[0]!.editorialReview!.latencyMs, hour);
  assert.equal(result.editorialReview.eligible, 1);
  assert.equal(result.editorialReview.reviewed, 1);
  assert.equal(result.editorialReview.rejected, 1);
  assert.equal(result.editorialReview.medianLatencyMs, hour);
  assert.deepEqual(result.editorialReview.reasons, [
    {
      decision: "rejected",
      reason: "Falta corroborar la fecha de publicación.",
      samples: 1,
      currentSamples: 1,
    },
  ]);
  assert.equal(result.editorialReview.unavailableHistoricalCounts.priorRejections, null);
  assert.equal(result.editorialReview.unavailableHistoricalCounts.regenerations, null);
  assert.equal(result.editorialReview.unavailableHistoricalCounts.corrections, null);
  assert.ok(result.cohorts.some((cohort) => "placement" in cohort && cohort.placement === "story"));
});

test("identifica una publicación extra sólo por el marcador explícito y permite filtrarla", () => {
  const extra = item("extra-feed", 24, "carousel");
  extra.instagramDailyExtraReason = "Ajuste editorial de muestra para fixture.";
  observe(extra, 24, ["reach", "shares"]);
  const result = analyzeInstagramGrowth([extra], [], { days: 7, limit: 10, dayType: "extra", placement: "feed" }, now);
  assert.equal(result.total, 1);
  assert.equal(result.items[0]!.dayType, "extra");
  assert.equal(result.items[0]!.placement, "feed");
  assert.ok(result.cohorts.some((cohort) => "dayType" in cohort && cohort.dayType === "extra"));
});
