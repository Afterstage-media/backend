export type EditorialAutomationRun = {
  week: string;
  status: string;
  completedAt: string | null;
  notes: Array<{ id: string; title: string; index?: number }>;
  outcome?: "draft_created" | "no_eligible_candidate" | "no_eligible_visual" | "failed";
  rejectionCounts?: Record<string, number>;
};

export type DailyEditorialReviewCandidate = {
  id: string;
  type: string;
  idempotencyKey?: string;
  editorialLaneKey?: string;
  revision?: string;
  currentReview?: { decision: "accepted" | "rejected"; revision: string; isCurrent: boolean } | null;
};
import { dailyEditorialStoryLaneFor } from "./editorial-lanes.js";

export const dailyStoryLimit = (configured = process.env.DAILY_EDITORIAL_STORY_LIMIT) => {
  if (configured === undefined || configured.trim() === "") return 3;
  const parsed = Number(configured);
  return Number.isFinite(parsed) ? Math.min(3, Math.max(0, Math.trunc(parsed))) : 3;
};

/** Request one bounded replacement only after every current-day candidate was rejected. */
export const rejectedDailyEditorialFallback = (
  candidates: DailyEditorialReviewCandidate[],
  day: string,
  type: "feed" | "story",
  acceptedCount = 0,
) => {
  if (type === "feed" ? acceptedCount > 0 : acceptedCount >= dailyStoryLimit()) return undefined;
  const dailyCandidates = candidates.filter((candidate) => {
    const key = candidate.editorialLaneKey ?? candidate.idempotencyKey ?? "";
    if (type === "feed")
      return candidate.type !== "story" && (key === `weekly-news:${day}` || key.startsWith(`weekly-news:${day}:feed-`));
    return candidate.type === "story" && dailyEditorialStoryLaneFor(candidate) === `daily-news-story:${day}`;
  });
  if (!dailyCandidates.length) return undefined;

  const fallbackAlreadyUsed = dailyCandidates.some((candidate) =>
    type === "feed"
      ? (candidate.idempotencyKey ?? "").startsWith(`weekly-news:${day}:feed-review-`)
      : (candidate.editorialLaneKey ?? candidate.idempotencyKey) === `daily-news-story:${day}:slot-3` ||
        (candidate.editorialLaneKey ?? candidate.idempotencyKey ?? "").startsWith(
          `daily-news-story:${day}:story-review-`,
        ),
  );
  if (fallbackAlreadyUsed) return undefined;

  const currentRejections = dailyCandidates.filter(
    (candidate) =>
      candidate.currentReview?.decision === "rejected" &&
      candidate.currentReview.isCurrent &&
      Boolean(candidate.revision) &&
      candidate.currentReview.revision === candidate.revision,
  );
  if (!currentRejections.length) return undefined;

  const hasUnreviewedAlternative = dailyCandidates.some(
    (candidate) =>
      !(
        candidate.currentReview?.isCurrent &&
        candidate.currentReview.revision === candidate.revision &&
        (candidate.currentReview.decision === "accepted" || candidate.currentReview.decision === "rejected")
      ),
  );
  if (hasUnreviewedAlternative) return undefined;

  const rejected = currentRejections.sort((a, b) => b.id.localeCompare(a.id))[0]!;
  return { rejectedCandidateId: rejected.id, retryToken: rejected.revision!.slice(0, 12) };
};

/** Keep feed and story runs visible independently; the story key sorts after the feed key. */
export const splitEditorialAutomationRuns = (runs: EditorialAutomationRun[]) => {
  const feed =
    [...runs].filter((run) => !/:story(?::|$)/.test(run.week)).sort((a, b) => b.week.localeCompare(a.week))[0] ?? null;
  const story =
    [...runs].filter((run) => /:story(?::|$)/.test(run.week)).sort((a, b) => b.week.localeCompare(a.week))[0] ?? null;
  return { feed, story };
};

/** The daily job catches up if the process starts late or misses the five-minute slot. */
export const isEditorialJobDue = (hour: number, minute: number, scheduledHour: number, scheduledMinute = 0) =>
  hour > scheduledHour || (hour === scheduledHour && minute >= scheduledMinute);

/** One editorial story opportunity in each ART daypart. */
export const dailyStoryWindowFor = (hour: number, minute: number) => {
  const minutes = hour * 60 + minute;
  if (minutes < 10 * 60 + 15) return undefined;
  if (minutes < 15 * 60 + 15) return { key: "slot-1", index: 1 };
  if (minutes < 20 * 60 + 15) return { key: "slot-2", index: 2 };
  return { key: "slot-3", index: 3 };
};
