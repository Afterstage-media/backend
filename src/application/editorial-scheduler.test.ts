import assert from "node:assert/strict";
import test from "node:test";
import { isEditorialJobDue, splitEditorialAutomationRuns } from "./editorial-scheduler.js";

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

test("status keeps today's feed visible beside later story run", () => {
  const runs = splitEditorialAutomationRuns([
    {
      week: "2026-12-11:story",
      status: "completed",
      completedAt: "story",
      notes: [{ id: "story", title: "Historia" }],
    },
    { week: "2026-12-11", status: "completed", completedAt: "feed", notes: [] },
    { week: "2026-12-10:story", status: "completed", completedAt: "old", notes: [] },
  ]);
  assert.equal(runs.feed?.week, "2026-12-11");
  assert.equal(runs.feed?.notes.length, 0);
  assert.equal(runs.story?.week, "2026-12-11:story");
});
