export type MusicEventCandidate = {
  id: string;
  name: string;
  artist?: string;
  venue?: string;
  address?: string;
  city?: string;
  genres?: string[];
  startsAt?: string | null;
  datePrecision?: "civil" | "instant";
  dates?: string[];
  endsAt?: string | null;
  status?: string;
  url?: string;
  source?: string;
  updatedAt?: string;
  sourceUpdatedAt?: string;
  latitude?: number | null;
  longitude?: number | null;
  price?: string;
  imageUrl?: string;
  [key: string]: unknown;
};

export type MusicZone = { cities?: string[]; latitude?: number; longitude?: number; radiusKm?: number };
export type MusicRankingWeights = {
  base: number;
  genres: number;
  address: number;
  confirmedPrice: number;
  image: number;
  distance: number;
  distanceKmDivisor: number;
  organizer: number;
  venueSource: number;
  ticketing: number;
};
const defaultMusicRankingWeights: MusicRankingWeights = {
  base: 35,
  genres: 12,
  address: 8,
  confirmedPrice: 6,
  image: 12,
  distance: 10,
  distanceKmDivisor: 10,
  organizer: 12,
  venueSource: 10,
  ticketing: 8,
};
export type WeeklyAgendaOptions = {
  now?: Date;
  days?: number;
  zone?: string;
  zones?: Record<string, MusicZone>;
  sourceDomains?: Record<string, "organizer" | "venue" | "ticketing">;
  rankingWeights?: MusicRankingWeights;
  limit?: number;
};

const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
const httpsUrl = (value?: string) => {
  try {
    const parsed = new URL(value ?? "");
    return parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
};
const eventDate = (event: MusicEventCandidate) =>
  [...(event.dates ?? []), event.startsAt]
    .filter((date): date is string => Boolean(date))
    .map(Date.parse)
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0];
const localDate = (date: Date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
const localTime = (date: Date) =>
  new Intl.DateTimeFormat("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
const sourceEvidence = (
  event: MusicEventCandidate,
  configured: Record<string, "organizer" | "venue" | "ticketing">,
) => {
  const sourceUrl = httpsUrl(event.url);
  if (!sourceUrl) return undefined;
  const host = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, "");
  const sourceType = Object.entries(configured).find(([domain]) => host === domain || host.endsWith(`.${domain}`))?.[1];
  const checkedAt = event.sourceUpdatedAt ?? event.updatedAt;
  const checked = checkedAt ? Date.parse(checkedAt) : Number.NaN;
  if (!sourceType || !Number.isFinite(checked)) return undefined;
  return { sourceType, sourceUrl, checkedAt: new Date(checked).toISOString(), host };
};

export const parseMusicSourceDomains = (value = process.env.AGENDA_VERIFIED_SOURCE_DOMAINS ?? "") => {
  const result: Record<string, "organizer" | "venue" | "ticketing"> = {};
  for (const entry of value.split(",")) {
    const [rawDomain, rawType] = entry
      .trim()
      .toLowerCase()
      .split("=")
      .map((part) => part.trim());
    if (!rawDomain || !rawType || !["organizer", "venue", "ticketing"].includes(rawType)) continue;
    const domain =
      rawDomain
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .split("/")[0] ?? "";
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) result[domain] = rawType as "organizer" | "venue" | "ticketing";
  }
  return result;
};

export const parseMusicZones = (value = process.env.AGENDA_ZONES_JSON ?? "") => {
  try {
    const parsed = JSON.parse(value) as Record<string, MusicZone>;
    return Object.fromEntries(Object.entries(parsed).map(([name, zone]) => [normalize(name), zone]));
  } catch {
    return {} as Record<string, MusicZone>;
  }
};

export const parseMusicRankingWeights = (value = process.env.AGENDA_RANKING_WEIGHTS_JSON ?? "") => {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const weights = { ...defaultMusicRankingWeights };
    for (const key of Object.keys(weights) as Array<keyof MusicRankingWeights>) {
      const candidate = parsed[key];
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) weights[key] = candidate;
    }
    if (weights.distanceKmDivisor === 0) weights.distanceKmDivisor = defaultMusicRankingWeights.distanceKmDivisor;
    return weights;
  } catch {
    return { ...defaultMusicRankingWeights };
  }
};

const zoneForEvent = (event: MusicEventCandidate, zones: Record<string, MusicZone>, requested?: string) => {
  const city = normalize(event.city ?? "");
  const cityMatch = Object.entries(zones).find(([, zone]) => zone.cities?.some((name) => normalize(name) === city));
  const zoneName = cityMatch?.[0] ?? "";
  if (requested && normalize(requested) !== zoneName) return undefined;
  if (cityMatch) return { name: cityMatch[0], matchedBy: "configured-city" as const };
  if (requested) return undefined;
  return { name: event.city?.trim() ?? "", matchedBy: "city" as const };
};

export const createWeeklyMusicAgenda = (events: MusicEventCandidate[], options: WeeklyAgendaOptions = {}) => {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const horizonMs = nowMs + (options.days ?? 7) * 86_400_000;
  const today = localDate(now);
  const lastDay = localDate(new Date(horizonMs));
  const zones = options.zones ?? parseMusicZones();
  const configuredDomains = options.sourceDomains ?? parseMusicSourceDomains();
  const weights = options.rankingWeights ?? parseMusicRankingWeights();
  const rejected: Record<string, number> = {};
  const reject = (reason: string) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };
  const candidates = events.flatMap((event) => {
    if (event.status === "cancelled") {
      reject("cancelled");
      return [];
    }
    if (event.status && event.status !== "planned") {
      reject("not-planned");
      return [];
    }
    const starts = eventDate(event);
    if (!starts) {
      reject("missing-date");
      return [];
    }
    const legacyCivilMidnight =
      event.datePrecision === undefined && new Date(starts).toISOString().endsWith("T00:00:00.000Z");
    const civilDate = event.datePrecision === "civil" || legacyCivilMidnight;
    const eventDay = civilDate ? new Date(starts).toISOString().slice(0, 10) : localDate(new Date(starts));
    if (civilDate ? eventDay < today || eventDay > lastDay : starts < nowMs || starts > horizonMs) {
      reject("outside-window");
      return [];
    }
    if (!event.artist?.trim() || !event.venue?.trim() || !event.city?.trim()) {
      reject("missing-location-or-artist");
      return [];
    }
    const source = sourceEvidence(event, configuredDomains);
    if (!source) {
      reject("unverified-or-stale-source");
      return [];
    }
    if (nowMs - Date.parse(source.checkedAt) > 7 * 86_400_000 || Date.parse(source.checkedAt) > nowMs + 60_000) {
      reject("stale-source");
      return [];
    }
    const zone = zoneForEvent(event, zones, options.zone);
    if (!zone) {
      reject("outside-zone");
      return [];
    }
    const canonicalName = normalize(event.artist);
    const dedupeKey = `${canonicalName}|${new Date(starts).toISOString().slice(0, 10)}|${normalize(event.venue)}|${normalize(event.city)}`;
    const genres = [...new Set((event.genres ?? []).map((genre) => genre.trim()).filter(Boolean))];
    const imageUrl = httpsUrl(event.imageUrl);
    const inConfiguredRadius = Boolean(
      zone.name && zones[zone.name]?.latitude !== undefined && event.latitude != null && event.longitude != null,
    );
    let distanceKm: number | undefined;
    if (inConfiguredRadius) {
      const center = zones[zone.name]!;
      const radians = (degree: number) => (degree * Math.PI) / 180;
      const dLat = radians(event.latitude! - center.latitude!);
      const dLng = radians(event.longitude! - center.longitude!);
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(radians(center.latitude!)) * Math.cos(radians(event.latitude!)) * Math.sin(dLng / 2) ** 2;
      distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      if (zones[zone.name]?.radiusKm !== undefined && distanceKm > zones[zone.name]!.radiusKm!) {
        reject("outside-zone-radius");
        return [];
      }
    }
    const utility =
      weights.base +
      (genres.length ? weights.genres : 0) +
      (event.address?.trim() ? weights.address : 0) +
      (event.price?.trim() ? weights.confirmedPrice : 0) +
      (imageUrl ? weights.image : 0) +
      (distanceKm !== undefined ? Math.max(0, weights.distance - distanceKm / weights.distanceKmDivisor) : 0) +
      (source.sourceType === "organizer"
        ? weights.organizer
        : source.sourceType === "venue"
          ? weights.venueSource
          : weights.ticketing);
    const visual = imageUrl
      ? {
          status: "candidate" as const,
          imageUrl,
          sourceUrl: source.sourceUrl,
          kind: "real-image-from-event-source" as const,
          evidence:
            "A feed exposed an image URL. The source is not assumed to be official or licensed; the autonomous reviewer checks visual relevance, event context and legitimate use.",
          approvalRequired: false as const,
        }
      : {
          status: "needs-selection" as const,
          imageUrl: null,
          reason:
            "No event image was supplied by the feed; continue through the existing Instagram image search and rights workflow.",
          recommendedWorkflow: "existing-instagram-media-pipeline" as const,
          approvalRequired: false as const,
        };
    return [{ event, starts, eventDay, civilDate, source, zone, genres, utility, distanceKm, visual, dedupeKey }];
  });
  const deduplicated = new Map<string, (typeof candidates)[number]>();
  for (const candidate of candidates) {
    const previous = deduplicated.get(candidate.dedupeKey);
    if (!previous || candidate.utility > previous.utility) deduplicated.set(candidate.dedupeKey, candidate);
  }
  const ranked = [...deduplicated.values()].sort((a, b) => b.utility - a.utility || a.starts - b.starts);
  const selected: typeof ranked = [];
  const genresByWeek = new Set<string>();
  for (const item of ranked) {
    if (selected.length >= (options.limit ?? 12)) break;
    const novelGenre = item.genres.some((genre) => !genresByWeek.has(normalize(genre)));
    if (selected.length >= 3 && !novelGenre && ranked.length > 4) continue;
    selected.push(item);
    item.genres.forEach((genre) => genresByWeek.add(normalize(genre)));
  }
  const weekStart = now.toISOString();
  return {
    schemaVersion: "afterstage.weekly-music-agenda.v1",
    generatedAt: weekStart,
    window: { from: weekStart, to: new Date(horizonMs).toISOString(), days: options.days ?? 7 },
    zone: options.zone ? normalize(options.zone) : null,
    selection: selected.map((item, index) => ({
      rank: index + 1,
      utilityScore: Math.round(item.utility * 10) / 10,
      whyUseful: [
        `${item.event.artist} toca en ${item.event.venue}, ${item.event.city}.`,
        `Fecha confirmada: ${item.eventDay}${item.civilDate ? "; hora no informada" : `, ${localTime(new Date(item.starts))} (hora de Buenos Aires)`}.`,
        item.event.price?.trim() ? `Precio publicado: ${item.event.price}.` : "Precio no informado por la fuente.",
        item.distanceKm !== undefined
          ? `A ${Math.round(item.distanceKm)} km del centro de la zona.`
          : `Agrupado por zona de ciudad: ${item.zone.name}.`,
        item.genres.length ? `Género: ${item.genres.join(", ")}.` : "Género por confirmar.",
      ],
      event: {
        id: item.event.id,
        name: item.event.name,
        artist: item.event.artist ?? "",
        venue: item.event.venue ?? "",
        address: item.event.address ?? "",
        city: item.event.city ?? "",
        genres: item.genres,
        startsAt: item.event.startsAt ?? null,
        dates: item.event.dates ?? [],
        endsAt: item.event.endsAt ?? null,
        status: item.event.status ?? "planned",
        url: item.event.url ?? "",
        ...(item.event.price ? { price: item.event.price } : {}),
        ...(item.event.imageUrl ? { imageUrl: item.event.imageUrl } : {}),
        ...(item.event.datePrecision ? { datePrecision: item.event.datePrecision } : {}),
        ...(item.event.latitude != null ? { latitude: item.event.latitude } : {}),
        ...(item.event.longitude != null ? { longitude: item.event.longitude } : {}),
      },
      schedule: {
        date: item.eventDay,
        time: item.civilDate ? null : localTime(new Date(item.starts)),
        timezone: "America/Argentina/Buenos_Aires",
        dateConfirmed: true,
        timeConfirmed: !item.civilDate,
      },
      zone: item.zone,
      distanceKm: item.distanceKm === undefined ? null : Math.round(item.distanceKm * 10) / 10,
      genres: item.genres,
      verification: { ...item.source, freshness: "verified-within-7-days" },
      visual: item.visual,
      trace: { eventId: item.event.id, sourceUrl: item.source.sourceUrl, sourceHost: item.source.host },
    })),
    counts: {
      considered: events.length,
      selected: selected.length,
      deduplicated: candidates.length - deduplicated.size,
    },
    rejected,
    generation: {
      automatic: true,
      publishable: selected.length > 0,
      reason: selected.length ? "verified-upcoming-events" : "insufficient-verified-data",
    },
    editorialReview: { role: "autonomous-editorial-supervisor", required: true, humanApprovalRequired: false },
    destination: { primary: "instagram", secondary: "web", publishingTriggered: false },
    visualContract: {
      useRealImages: true,
      officialSourceRequired: false,
      reviewerMustCheck: ["visual-relevance", "event-context", "legitimate-use"],
      missingImageAction: "continue-existing-instagram-image-search-and-rights-workflow",
      noSyntheticArt: true,
    },
  };
};
