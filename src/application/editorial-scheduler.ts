export type EditorialAutomationRun = {
  week: string;
  status: string;
  completedAt: string | null;
  notes: Array<{ id: string; title: string; index?: number }>;
  outcome?: "draft_created" | "no_eligible_candidate" | "no_eligible_visual" | "failed";
  rejectionCounts?: Record<string, number>;
};

/** Keep feed and story runs visible independently; the story key sorts after the feed key. */
export const splitEditorialAutomationRuns = (runs: EditorialAutomationRun[]) => {
  const feed =
    [...runs].filter((run) => !run.week.endsWith(":story")).sort((a, b) => b.week.localeCompare(a.week))[0] ?? null;
  const story =
    [...runs].filter((run) => run.week.endsWith(":story")).sort((a, b) => b.week.localeCompare(a.week))[0] ?? null;
  return { feed, story };
};

/** The daily job catches up if the process starts late or misses the five-minute slot. */
export const isEditorialJobDue = (hour: number, minute: number, scheduledHour: number, scheduledMinute = 0) =>
  hour > scheduledHour || (hour === scheduledHour && minute >= scheduledMinute);
