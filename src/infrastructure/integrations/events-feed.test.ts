import test from "node:test";
import assert from "node:assert/strict";
import { parseEventsFeed } from "./events-feed.js";

test("parsea RSS y Atom de eventos próximos", () => {
  const xml = `<rss><channel><item><title>Las Perlas en Niceto</title><link>https://example.com/evento</link><eventDate>2099-10-11T21:00:00Z</eventDate><pubDate>2099-09-01T21:00:00Z</pubDate><venue>Niceto Club</venue><city>Buenos Aires</city><artist>Las Perlas</artist></item><item><title>Fecha pasada</title><eventDate>2020-01-01T00:00:00Z</eventDate></item></channel></rss>`;
  const events = parseEventsFeed(xml, "https://example.com/feed.xml");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.name, "Las Perlas en Niceto");
  assert.equal(events[0]?.venue, "Niceto Club");
  assert.equal(events[0]?.url, "https://example.com/evento");
});

test("solo usa fecha del evento y preserva cancelación, timestamp de fuente, precio e imagen", () => {
  const events = parseEventsFeed(
    `<rss><channel><item><title>Fecha cancelada</title><link>https://example.com/evento</link><pubDate>2099-09-01T21:00:00Z</pubDate><eventStatus>cancelled</eventStatus><price>$12000</price><genre>Jazz</genre><media:content url="https://example.com/poster.jpg" /></item><item><title>Sin fecha confirmada</title><link>https://example.com/sin-fecha</link><pubDate>2099-10-11T21:00:00Z</pubDate></item></channel></rss>`,
    "https://example.com/feed.xml",
  );
  assert.equal(events[0]?.status, "cancelled");
  assert.equal(events[0]?.startsAt, null);
  assert.equal(events[0]?.sourceUpdatedAt, "2099-09-01T21:00:00.000Z");
  assert.equal(events[0]?.price, "$12000");
  assert.deepEqual(events[0]?.genres, ["Jazz"]);
  assert.equal(events[0]?.imageUrl, "https://example.com/poster.jpg");
  assert.equal(events[1]?.startsAt, null, "la fecha de publicación no se presenta como horario del show");
});

test("tolera fechas inválidas sin romper el feed", () => {
  const events = parseEventsFeed(
    `<feed><entry><title><![CDATA[Evento sin fecha]]></title><link href="https://example.com/e" /></entry></feed>`,
    "https://example.com/atom.xml",
  );
  assert.equal(events.length, 1);
  assert.equal(events[0]?.startsAt, null);
});
