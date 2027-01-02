/** Canonical editorial lane identity for native and legacy daily stories. */
export function dailyEditorialStoryLaneFor(item: {
  type: string;
  idempotencyKey?: string;
  editorialLaneKey?: string;
}): string | undefined {
  if (item.type !== "story") return undefined;
  const key = item.editorialLaneKey ?? item.idempotencyKey ?? "";
  const match = key.match(
    /^daily-news-story:(\d{4}-\d{2}-\d{2})(?::(?:slot-[1-3]|teaser|story-review-[a-f0-9]{12}|accepted-slot-[1-3]))?$/,
  );
  return match ? `daily-news-story:${match[1]}` : undefined;
}

export function isNativeEditorialItem(item: {
  type: string;
  idempotencyKey?: string;
  editorialLaneKey?: string;
}): boolean {
  const key = item.idempotencyKey ?? "";
  return (
    dailyEditorialStoryLaneFor(item) !== undefined ||
    /^(?:weekly-news:\d{4}-\d{2}-\d{2}(?::feed-(?:0915|1415|review-[a-f0-9]{12}))?|editorial-extra:\d{4}-\d{2}-\d{2}:feed-[a-f0-9]{12})$/.test(
      key,
    )
  );
}
