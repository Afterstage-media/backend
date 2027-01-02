import assert from "node:assert/strict";
import test from "node:test";
import {
  isEditorialJobDue,
  dailyStoryLimit,
  dailyStoryWindowFor,
  rejectedDailyEditorialFallback,
  splitEditorialAutomationRuns,
} from "./editorial-scheduler.js";

test("daily feed catches up after the 09:00 ART slot without running early", () => {
  assert.equal(isEditorialJobDue(8, 59, 9), false);
  assert.equal(isEditorialJobDue(9, 0, 9), true);
  assert.equal(isEditorialJobDue(16, 17, 9), true);
});

test("story job catches up after its 09:30 ART slot", () => {
  assert.equal(isEditorialJobDue(9, 29, 9, 30), false);
  assert.equal(isEditorialJobDue(9, 30, 9, 30), true);
  assert.equal(isEditorialJobDue(16, 17, 9, 30), true);
});

test("distributes story drafts across three ART windows and caps configuration at three", () => {
  assert.equal(dailyStoryWindowFor(10, 14), undefined);
  assert.deepEqual(dailyStoryWindowFor(10, 15), { key: "slot-1", index: 1 });
  assert.deepEqual(dailyStoryWindowFor(15, 15), { key: "slot-2", index: 2 });
  assert.deepEqual(dailyStoryWindowFor(20, 15), { key: "slot-3", index: 3 });
  assert.equal(dailyStoryLimit("2"), 2);
  assert.equal(dailyStoryLimit("3"), 3);
  assert.equal(dailyStoryLimit("12"), 3);
  assert.equal(dailyStoryLimit("invalid"), 3);
});

test("status keeps today's feed visible beside later story run", () => {
  const runs = splitEditorialAutomationRuns([
    {
      week: "2026-12-11:story:slot-2",
      status: "completed",
      completedAt: "story",
      notes: [{ id: "story", title: "Historia" }],
    },
    { week: "2026-12-11", status: "completed", completedAt: "feed", notes: [] },
    { week: "2026-12-10:story", status: "completed", completedAt: "old", notes: [] },
  ]);
  assert.equal(runs.feed?.week, "2026-12-11");
  assert.equal(runs.feed?.notes.length, 0);
  assert.equal(runs.story?.week, "2026-12-11:story:slot-2");
});

test("only requests one replacement after every current-day feed candidate was rejected", () => {
  const rejected = {
    id: "rejected-feed",
    type: "carousel",
    idempotencyKey: "weekly-news:2026-12-31",
    revision: "a".repeat(64),
    currentReview: { decision: "rejected" as const, revision: "a".repeat(64), isCurrent: true },
  };
  const stale = {
    ...rejected,
    id: "stale-feed",
    idempotencyKey: "weekly-news:2026-12-30",
    revision: "b".repeat(64),
    currentReview: { decision: "rejected" as const, revision: "b".repeat(64), isCurrent: true },
  };
  assert.deepEqual(rejectedDailyEditorialFallback([rejected, stale], "2026-12-31", "feed"), {
    rejectedCandidateId: "rejected-feed",
    retryToken: "a".repeat(12),
  });
  assert.equal(
    rejectedDailyEditorialFallback(
      [
        rejected,
        { ...rejected, id: "pending-feed", idempotencyKey: "weekly-news:2026-12-31:feed-0915", currentReview: null },
      ],
      "2026-12-31",
      "feed",
    ),
    undefined,
  );
  assert.equal(
    rejectedDailyEditorialFallback(
      [
        rejected,
        { ...rejected, id: "replacement-feed", idempotencyKey: `weekly-news:2026-12-31:feed-review-${"c".repeat(12)}` },
      ],
      "2026-12-31",
      "feed",
    ),
    undefined,
  );
});

test("offers a story reserve after rejection only while fewer than three stories are accepted", () => {
  const rejected = {
    id: "rejected-story",
    type: "story",
    idempotencyKey: "daily-news-story:2026-12-31:slot-1",
    revision: "d".repeat(64),
    currentReview: { decision: "rejected" as const, revision: "d".repeat(64), isCurrent: true },
  };
  assert.deepEqual(rejectedDailyEditorialFallback([rejected], "2026-12-31", "story", 1), {
    rejectedCandidateId: "rejected-story",
    retryToken: "d".repeat(12),
  });
  assert.deepEqual(rejectedDailyEditorialFallback([rejected], "2026-12-31", "story", 2), {
    rejectedCandidateId: "rejected-story",
    retryToken: "d".repeat(12),
  });
  assert.equal(rejectedDailyEditorialFallback([rejected], "2026-12-31", "story", 3), undefined);
  assert.equal(
    rejectedDailyEditorialFallback(
      [
        rejected,
        {
          id: "already-used-review-lane",
          type: "story",
          idempotencyKey: "afterstage-story-20261231-band-v1",
          editorialLaneKey: `daily-news-story:2026-12-31:story-review-${"e".repeat(12)}`,
        },
      ],
      "2026-12-31",
      "story",
      1,
    ),
    undefined,
  );
});
