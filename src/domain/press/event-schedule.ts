export const eventScheduleEnd = (event: {
  startsAt?: string | null;
  endsAt?: string | null;
  dates?: string[];
}): number | undefined => {
  const dates = [...(event.dates ?? []), event.startsAt, event.endsAt]
    .filter((date): date is string => Boolean(date))
    .map(Date.parse)
    .filter(Number.isFinite);
  return dates.length ? Math.max(...dates) : undefined;
};

export const eventScheduleExpired = (
  event: { startsAt?: string | null; endsAt?: string | null; dates?: string[]; datePrecision?: "civil" | "instant" },
  now: number,
) => {
  // Legacy records have no precision field; UTC midnight is ambiguous, so retain
  // the historical date-only convention only for those records.
  const civilDate = (value: string) =>
    /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(value) &&
    (event.datePrecision === "civil" || event.datePrecision === undefined);
  const values = [...(event.dates ?? []), event.startsAt, event.endsAt].filter((value): value is string =>
    Boolean(value),
  );
  const end = values.length
    ? Math.max(
        ...values.map((value) => {
          const timestamp = Date.parse(value);
          if (!civilDate(value)) return timestamp;
          const dateEnd = new Date(`${value.slice(0, 10)}T23:59:59.999-03:00`).getTime();
          return dateEnd;
        }),
      )
    : undefined;
  return end !== undefined && end < now;
};
