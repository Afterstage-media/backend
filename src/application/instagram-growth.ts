import type {
  ContentItem,
  InstagramAccountObservation,
  InstagramMetricObservation,
  InstagramMetrics,
} from "../domain/content/types.js";

export const metricKeys = [
  "reach",
  "shares",
  "saves",
  "comments",
  "likes",
  "totalInteractions",
  "impressions",
  "plays",
] as const;
type MetricKey = (typeof metricKeys)[number];
const hour = 3_600_000;
const slots = [
  { label: "2h", target: 2 * hour, tolerance: hour },
  { label: "24h", target: 24 * hour, tolerance: 4 * hour },
  { label: "7d", target: 168 * hour, tolerance: 24 * hour },
] as const;
type Slot = (typeof slots)[number]["label"];

const ageOf = (observation: InstagramMetricObservation) =>
  Date.parse(observation.metrics.fetchedAt) - Date.parse(observation.publishedAt);

const matches = (age: number, slot: (typeof slots)[number], story: boolean) =>
  Number.isFinite(age) &&
  age >= (story && slot.label === "24h" ? 20 * hour : slot.target - slot.tolerance) &&
  age <= (story && slot.label === "24h" ? 24 * hour : slot.target + slot.tolerance);

const historyFor = (item: ContentItem): InstagramMetricObservation[] => {
  const history = (item.instagramMetricObservations ?? []).filter(
    (entry) => entry.mediaId === item.remoteIds.instagram,
  );
  const publishedAt = item.instagramMediaPublishedAt ?? item.publishedAt;
  const metrics = item.instagramMetrics;
  // Existing installations have one timestamped reading. Its observed fields remain authoritative.
  if (
    item.remoteIds.instagram &&
    publishedAt &&
    metrics?.observed?.length &&
    Date.parse(metrics.fetchedAt) >= Date.parse(publishedAt) &&
    !history.some((entry) => entry.metrics.fetchedAt === metrics.fetchedAt)
  )
    history.push({ mediaId: item.remoteIds.instagram, publishedAt, metrics });
  return history;
};

export function instagramObservationPriority(item: ContentItem, now: number): number | null {
  if (!item.remoteIds.instagram || !item.publishedAt || item.status !== "published") return null;
  const age = now - Date.parse(item.instagramMediaPublishedAt ?? item.publishedAt);
  const story = item.type === "story";
  const history = historyFor(item);
  const deadlines = slots.flatMap((slot) => {
    if (story && slot.label === "7d") return [];
    const start = story && slot.label === "24h" ? 20 * hour : slot.target;
    const end = story && slot.label === "24h" ? 24 * hour : slot.target + slot.tolerance;
    return age >= start && age < end && !history.some((entry) => matches(ageOf(entry), slot, story)) ? [end - age] : [];
  });
  if (deadlines.length) return Math.min(...deadlines);
  // Recovery is lower priority than a window that is about to close.
  if (
    !story &&
    age > 3 * hour &&
    age < 28 * 24 * hour &&
    (!item.instagramMetrics || now - Date.parse(item.instagramMetrics.fetchedAt) >= 7 * 24 * hour)
  )
    return Number.POSITIVE_INFINITY;
  return null;
}

export const nextInstagramObservationDue = (item: ContentItem, now: number) =>
  instagramObservationPriority(item, now) !== null;

const observedMetrics = (metrics: InstagramMetrics): Record<MetricKey, number | null> =>
  Object.fromEntries(
    metricKeys.map((key) => [
      key,
      metrics.observed?.includes(key) && Number.isFinite(metrics[key]) && metrics[key] >= 0 ? metrics[key] : null,
    ]),
  ) as Record<MetricKey, number | null>;

export function analyzeInstagramGrowth(
  contents: ContentItem[],
  accounts: InstagramAccountObservation[],
  options: {
    days: number;
    limit: number;
    pillar?: string;
    topic?: string;
    format?: ContentItem["type"];
    city?: string;
    audienceAge?: string;
    dayType?: "normal" | "extra";
  },
  now = Date.now(),
) {
  const since = now - options.days * 24 * hour;
  const published = contents
    .filter(
      (item) =>
        item.status === "published" &&
        item.remoteIds.instagram &&
        item.publishedAt &&
        (!options.pillar || item.editorialMetadata?.pillar === options.pillar) &&
        (!options.topic || item.editorialMetadata?.topic === options.topic) &&
        (!options.format || item.type === options.format) &&
        (!options.city || item.editorialMetadata?.city === options.city) &&
        (!options.audienceAge || item.editorialMetadata?.audienceAge === options.audienceAge) &&
        (!options.dayType || item.editorialMetadata?.dayType === options.dayType) &&
        Date.parse(item.instagramMediaPublishedAt ?? item.publishedAt) >= since &&
        Date.parse(item.instagramMediaPublishedAt ?? item.publishedAt) <= now,
    )
    .sort((a, b) =>
      (b.instagramMediaPublishedAt ?? b.publishedAt ?? "").localeCompare(
        a.instagramMediaPublishedAt ?? a.publishedAt ?? "",
      ),
    );
  const items = published.map((item) => {
    const observations = historyFor(item);
    const windows = slots
      .filter((slot) => !(item.type === "story" && slot.label === "7d"))
      .map((slot) => {
        const best = observations
          .filter(
            (entry) => matches(ageOf(entry), slot, item.type === "story") && Date.parse(entry.metrics.fetchedAt) <= now,
          )
          .sort((a, b) => Math.abs(ageOf(a) - slot.target) - Math.abs(ageOf(b) - slot.target))[0];
        return {
          window: slot.label,
          fetchedAt: best?.metrics.fetchedAt ?? null,
          ageHours: best ? ageOf(best) / hour : null,
          metrics: best ? observedMetrics(best.metrics) : null,
        };
      });
    return {
      id: item.id,
      title: item.title,
      format: item.type,
      publishedAt: item.instagramMediaPublishedAt ?? item.publishedAt,
      publicationState: item.instagramRemoval?.status === "removed" ? "retired" : "valid",
      editorial: item.editorialMetadata ?? null,
      latest:
        item.instagramMetrics &&
        observations.some((entry) => entry.metrics.fetchedAt === item.instagramMetrics?.fetchedAt)
          ? { fetchedAt: item.instagramMetrics.fetchedAt, metrics: observedMetrics(item.instagramMetrics) }
          : null,
      windows,
    };
  });
  const groups = new Map<string, { format: ContentItem["type"]; window: Slot; values: Record<MetricKey, number[]> }>();
  for (const item of items)
    for (const window of item.windows) {
      const key = item.format + ":" + window.window;
      let group = groups.get(key);
      if (!group) {
        group = {
          format: item.format,
          window: window.window,
          values: Object.fromEntries(metricKeys.map((metric) => [metric, []])) as unknown as Record<
            MetricKey,
            number[]
          >,
        };
        groups.set(key, group);
      }
      if (window.metrics)
        for (const metric of metricKeys) {
          const value = window.metrics[metric];
          if (value !== null) group.values[metric].push(value);
        }
    }
  const aggregates = [...groups.values()].map(({ format, window, values }) => ({
    format,
    window,
    metrics: Object.fromEntries(
      metricKeys.map((metric) => {
        const samples = values[metric];
        const sum = samples.reduce((a, b) => a + b, 0);
        return [
          metric,
          {
            samples: samples.length,
            sum: samples.length ? sum : null,
            mean: samples.length ? sum / samples.length : null,
          },
        ];
      }),
    ),
  }));
  const cohortGroups = new Map<string, { key: Record<string, string>; items: typeof items }>();
  for (const item of items) {
    if (item.publicationState !== "valid") continue;
    for (const dimension of ["pillar", "topic", "format", "city", "audienceAge", "dayType"] as const) {
      const value = dimension === "format" ? item.format : item.editorial?.[dimension];
      if (!value) continue;
      const key = JSON.stringify({ dimension, value });
      const group = cohortGroups.get(key) ?? { key: { [dimension]: value }, items: [] };
      group.items.push(item);
      cohortGroups.set(key, group);
    }
  }
  const median = (values: number[]) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  };
  const cohorts = [...cohortGroups.values()].map(({ key, items: cohortItems }) => ({
    ...key,
    windows: slots.map((slot) => {
      const rows = cohortItems.flatMap((item) => {
        const metrics = item.windows.find((entry) => entry.window === slot.label)?.metrics;
        if (!metrics) return [];
        const reach = metrics.reach;
        const shares = metrics.shares;
        const saves = metrics.saves;
        return [{ reach, shares, saves }];
      });
      const rates = (metric: "shares" | "saves") => {
        const values = rows.flatMap((row) =>
          row.reach !== null && row.reach > 0 && row[metric] !== null ? [(row[metric]! / row.reach) * 100] : [],
        );
        return { n: values.length, medianPer100Reach: median(values) };
      };
      return {
        window: slot.label,
        n: rows.length,
        medianReach: median(rows.flatMap((row) => (row.reach === null ? [] : [row.reach]))),
        sharesPer100Reach: rates("shares"),
        savesPer100Reach: rates("saves"),
      };
    }),
  }));
  const latestAccount = accounts
    .filter((entry) => Date.parse(entry.fetchedAt) <= now)
    .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))[0];
  const fresh = latestAccount && now - Date.parse(latestAccount.fetchedAt) <= 2 * hour ? latestAccount : null;
  const followerChanges = [24, 168].map((hours) => {
    const target = fresh ? Date.parse(fresh.fetchedAt) - hours * hour : 0;
    const tolerance = (hours === 24 ? 2 : 6) * hour;
    const baseline = fresh
      ? accounts
          .filter(
            (entry) =>
              entry.accountId === fresh.accountId && Math.abs(Date.parse(entry.fetchedAt) - target) <= tolerance,
          )
          .sort((a, b) => Math.abs(Date.parse(a.fetchedAt) - target) - Math.abs(Date.parse(b.fetchedAt) - target))[0]
      : null;
    return {
      window: hours === 24 ? "24h" : "7d",
      from: baseline?.fetchedAt ?? null,
      to: fresh?.fetchedAt ?? null,
      net: baseline && fresh ? fresh.followers - baseline.followers : null,
    };
  });
  return {
    asOf: new Date(now).toISOString(),
    days: options.days,
    total: items.length,
    items: items.slice(0, options.limit),
    aggregates,
    cohorts,
    followers: { count: fresh?.followers ?? null, fetchedAt: fresh?.fetchedAt ?? null, changes: followerChanges },
  };
}
