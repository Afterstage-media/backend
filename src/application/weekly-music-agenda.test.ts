import test from "node:test";
import assert from "node:assert/strict";
import {
  createWeeklyMusicAgenda,
  parseMusicRankingWeights,
  parseMusicSourceDomains,
  parseMusicZones,
} from "./weekly-music-agenda.js";

const now = new Date("2027-04-01T12:00:00.000Z");
const event = (overrides: Record<string, unknown> = {}) => ({
  id: "event-1",
  name: "Show de prueba",
  artist: "Artista Uno",
  venue: "Sala Centro",
  city: "San Martín",
  genres: ["Rock"],
  startsAt: "2027-04-04T23:00:00.000Z",
  status: "planned",
  url: "https://tickets.example.test/evento",
  sourceUpdatedAt: "2027-04-01T10:00:00.000Z",
  latitude: -34.57,
  longitude: -58.53,
  ...overrides,
});
const baseOptions = {
  now,
  sourceDomains: { "example.test": "ticketing" as const },
  zones: { norte: { cities: ["San Martín"], latitude: -34.58, longitude: -58.52, radiusKm: 30 } },
};

test("selecciona shows verificados en siete días con fuente, precio y visual trazables", () => {
  const agenda = createWeeklyMusicAgenda(
    [event({ price: "$10.000", imageUrl: "https://tickets.example.test/poster.jpg" })],
    baseOptions,
  );
  assert.equal(agenda.selection.length, 1);
  assert.equal(agenda.selection[0]?.verification.sourceType, "ticketing");
  assert.equal(agenda.selection[0]?.event.price, "$10.000");
  assert.equal(agenda.selection[0]?.visual.status, "candidate");
  assert.equal(agenda.selection[0]?.zone.name, "norte");
  assert.equal(agenda.generation.publishable, true);
});

test("excluye vencidos, cancelados, fechas faltantes y evidencia vieja o no confiable", () => {
  const agenda = createWeeklyMusicAgenda(
    [
      event({ id: "expired", startsAt: "2027-03-30T23:00:00.000Z" }),
      event({ id: "cancelled", status: "cancelled" }),
      event({ id: "missing-date", startsAt: null }),
      event({ id: "stale", sourceUpdatedAt: "2027-03-20T10:00:00.000Z" }),
      event({ id: "untrusted", url: "https://unknown.test/event" }),
    ],
    baseOptions,
  );
  assert.equal(agenda.selection.length, 0);
  assert.equal(agenda.generation.reason, "insufficient-verified-data");
  assert.equal(agenda.rejected.cancelled, 1);
  assert.equal(agenda.rejected["missing-date"], 1);
  assert.equal(agenda.rejected["stale-source"], 1);
});

test("deduplica por artista, día, recinto y ciudad, prioriza mejor evidencia y conserva variedad", () => {
  const duplicate = event({
    id: "duplicate",
    url: "https://tickets.example.test/better",
    imageUrl: "https://tickets.example.test/real.jpg",
  });
  const metal = event({ id: "metal", artist: "Metal Act", genres: ["Metal"], startsAt: "2027-04-05T22:00:00.000Z" });
  const agenda = createWeeklyMusicAgenda([event(), duplicate, metal], baseOptions);
  assert.equal(agenda.counts.deduplicated, 1);
  assert.equal(agenda.selection.length, 2);
  assert.equal(agenda.selection[0]?.event.id, "duplicate");
  assert.deepEqual(new Set(agenda.selection.flatMap((item) => item.genres)), new Set(["Rock", "Metal"]));
});

test("filtra por zona configurable y calcula proximidad cuando hay coordenadas", () => {
  const nearby = createWeeklyMusicAgenda([event()], { ...baseOptions, zone: "norte" });
  const other = createWeeklyMusicAgenda([event()], { ...baseOptions, zone: "sur" });
  assert.equal(nearby.selection.length, 1);
  assert.equal(nearby.selection[0]?.distanceKm !== null, true);
  assert.equal(other.selection.length, 0);
  assert.equal(other.rejected["outside-zone"], 1);
});

test("trata una fecha civil como día sin horario y no la descarta al pasar medianoche UTC", () => {
  const agenda = createWeeklyMusicAgenda(
    [event({ startsAt: "2027-04-01T00:00:00.000Z", datePrecision: "civil" })],
    baseOptions,
  );
  assert.equal(agenda.selection.length, 1);
  assert.equal(agenda.selection[0]?.schedule.date, "2027-04-01");
  assert.equal(agenda.selection[0]?.schedule.time, null);
  assert.equal(agenda.selection[0]?.schedule.timeConfirmed, false);
});

test("interpreta el marcador legacy a medianoche como fecha sin hora, salvo precisión instant explícita", () => {
  const legacy = createWeeklyMusicAgenda([event({ startsAt: "2027-04-04T00:00:00.000Z" })], baseOptions);
  const exact = createWeeklyMusicAgenda(
    [event({ startsAt: "2027-04-04T00:00:00.000Z", datePrecision: "instant" })],
    baseOptions,
  );
  assert.equal(legacy.selection[0]?.schedule.timeConfirmed, false);
  assert.equal(exact.selection[0]?.schedule.timeConfirmed, true);
});

test("parsea listas configurables sin asumir una ciudad fija", () => {
  assert.deepEqual(parseMusicSourceDomains("tickets.example= ticketing, venue.example=venue"), {
    "tickets.example": "ticketing",
    "venue.example": "venue",
  });
  assert.deepEqual(Object.keys(parseMusicZones('{"Zona Este":{"cities":["San Martín"]}}')), ["zona este"]);
});

test("permite configurar pesos del ranking con defaults seguros", () => {
  const weights = parseMusicRankingWeights('{"base":1,"organizer":30,"distanceKmDivisor":0,"unknown":999}');
  assert.equal(weights.base, 1);
  assert.equal(weights.organizer, 30);
  assert.equal(weights.distanceKmDivisor, 10);
  assert.equal(weights.genres, 12);
  const agenda = createWeeklyMusicAgenda([event()], {
    ...baseOptions,
    rankingWeights: {
      ...weights,
      base: 0,
      genres: 0,
      address: 0,
      confirmedPrice: 0,
      image: 0,
      distance: 0,
      organizer: 0,
      venueSource: 0,
      ticketing: 1,
    },
  });
  assert.equal(agenda.selection[0]?.utilityScore, 1);
});
