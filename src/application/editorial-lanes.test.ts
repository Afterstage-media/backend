import assert from "node:assert/strict";
import test from "node:test";
import { dailyEditorialStoryLaneFor, isNativeEditorialItem } from "./editorial-lanes.js";

test("recognizes legacy and review-key stories as one dated editorial lane", () => {
  for (const idempotencyKey of [
    "daily-news-story:2030-04-01",
    "daily-news-story:2030-04-01:slot-2",
    "daily-news-story:2030-04-01:teaser",
    "daily-news-story:2030-04-01:story-review-a1b2c3d4e5f6",
  ]) {
    const item = { type: "story", idempotencyKey };
    assert.equal(dailyEditorialStoryLaneFor(item), "daily-news-story:2030-04-01");
    assert.equal(isNativeEditorialItem(item), true);
  }
  assert.equal(
    dailyEditorialStoryLaneFor({ type: "story", editorialLaneKey: "daily-news-story:2030-04-01:accepted-slot-2" }),
    "daily-news-story:2030-04-01",
  );
  const assigned = {
    type: "story",
    idempotencyKey: "afterstage-story-20300401-band-v1",
    editorialLaneKey: "daily-news-story:2030-04-01:story-review-a1b2c3d4e5f6",
  };
  assert.equal(dailyEditorialStoryLaneFor(assigned), "daily-news-story:2030-04-01");
  assert.equal(isNativeEditorialItem(assigned), true);
});

test("does not classify malformed or non-story keys as a story lane", () => {
  assert.equal(
    dailyEditorialStoryLaneFor({ type: "story", idempotencyKey: "daily-news-story:2030-04-01:slot-4" }),
    undefined,
  );
  assert.equal(dailyEditorialStoryLaneFor({ type: "post", idempotencyKey: "daily-news-story:2030-04-01" }), undefined);
  assert.equal(isNativeEditorialItem({ type: "post", idempotencyKey: "daily-news-story:2030-04-01" }), false);
});
