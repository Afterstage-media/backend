import type { ContentItem } from "./types.js";

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Argentina/Buenos_Aires",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function argentinaFeedDay(value: Date | string): string | undefined {
  const date = typeof value === "string" ? new Date(value) : value;
  if (!Number.isFinite(date.getTime())) return undefined;
  const parts = Object.fromEntries(dayFormatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function isInstagramFeed(item: ContentItem): boolean {
  return item.channels.includes("instagram") && item.type !== "story";
}

export function regularFeedDay(item: ContentItem): string | undefined {
  if (!isInstagramFeed(item) || item.instagramDailyExtraReason) return undefined;
  if (item.status === "published" || item.instagramPublicationState === "published" || item.remoteIds.instagram)
    return argentinaFeedDay(item.publishedAt ?? item.instagramMediaPublishedAt ?? item.updatedAt);
  if (item.instagramPublicationState === "attempting" || item.instagramPublicationState === "uncertain")
    return argentinaFeedDay(item.updatedAt);
  if (item.status === "scheduled" && item.scheduledAt) return argentinaFeedDay(item.scheduledAt);
  return undefined;
}

export function regularFeedOccupant(items: ContentItem[], day: string): ContentItem | undefined {
  return items
    .filter((item) => regularFeedDay(item) === day)
    .sort(
      (a, b) =>
        Number(a.status === "scheduled") - Number(b.status === "scheduled") ||
        (a.publishedAt ?? a.scheduledAt ?? a.updatedAt).localeCompare(b.publishedAt ?? b.scheduledAt ?? b.updatedAt) ||
        a.id.localeCompare(b.id),
    )[0];
}
