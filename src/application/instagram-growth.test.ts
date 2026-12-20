import test from "node:test";
import assert from "node:assert/strict";
import type { ContentItem, InstagramMetrics } from "../domain/content/types.js";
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
