import assert from "node:assert/strict";
import test from "node:test";
import {
  AiNewsManager,
  argentinaEditorialDate,
  chooseDailyEditorialStories,
  chooseEditorialStory,
  type AiNewsStore,
} from "./ai-news-manager.js";
import type { NewsSource, ScrapedItem } from "../domain/ai-news/types.js";

class MemoryNewsStore implements AiNewsStore {
  sources: NewsSource[] = [];
  items: ScrapedItem[] = [];
  async listSources() {
    return this.sources;
  }
  async saveSource(source: NewsSource) {
    this.sources = [...this.sources.filter((item) => item.id !== source.id), source];
  }
  async removeSource(id: string) {
    const before = this.sources.length;
    this.sources = this.sources.filter((item) => item.id !== id);
    return this.sources.length < before;
  }
  async listItems(topic?: string) {
    return this.items.filter((item) => !topic || item.topic === topic);
  }
  async findItemsByIds(ids: string[]) {
    return ids.flatMap((id) => this.items.filter((item) => item.id === id));
  }
  async saveItems(items: ScrapedItem[]) {
    for (const item of items) {
      const existing = this.items.findIndex((candidate) => candidate.url === item.url);
      if (existing >= 0) this.items[existing] = item;
      else this.items.push(item);
    }
  }
}

const verifiedPublisherPage = (title: string, siteName: string, canonicalUrl: string, description: string) =>
  new Response(
    "<html><head><title>" +
      title +
      " - " +
      siteName +
      '</title><meta property="og:title" content="' +
      title +
      '"><meta property="og:site_name" content="' +
      siteName +
      '"><meta property="og:description" content="' +
      description +
      '"><link rel="canonical" href="' +
      canonicalUrl +
      '"></head><body></body></html>',
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );

test("mapea el ranking de Gemini por índices a IDs de fuente verificados", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  context.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
  const publishedAt = new Date().toUTCString();
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search")) {
      return new Response(
        `<rss><channel><item><title>Festival musical anuncia su regreso</title><link>https://news.google.com/rss/articles/example</link><pubDate>${publishedAt}</pubDate><source>Medio musical</source><description>La próxima edición será en Argentina.</description></item></channel></rss>`,
        { status: 200 },
      );
    }
    if (url === "https://news.google.com/rss/articles/example")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/notas/festival" } });
    if (url === "https://93.184.215.14/notas/festival")
      return verifiedPublisherPage(
        "Festival musical anuncia su regreso",
        "Medio musical",
        url,
        "La organización confirmó el regreso del festival con tres escenarios, artistas regionales y entradas generales a la venta desde el viernes próximo.",
      );
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    stories: [{ itemIndexes: [0], relevanceScore: 92, reason: "Novedad reciente con impacto local." }],
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  });

  const result = await new AiNewsManager(store).discoverWeekly("música Argentina", 7, 10);

  assert.equal(result.candidatesScanned, 1);
  assert.equal(result.stories.length, 1);
  assert.equal(result.rankingMethod, "gemini");
  assert.equal(result.stories[0]?.itemIds[0], store.items[0]?.id);
  assert.equal(result.stories[0]?.items[0]?.sourceName, "Medio musical");
});

test("agrupa el mismo anuncio de Duki entre medios antes de enviar candidatos a Gemini", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const publishedAt = new Date().toUTCString();
  let modelCandidateCount = -1;
  context.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(`<rss><channel>
      <item><title>Duki anunció su gira por 23 provincias con 23 shows - Diario</title><link>https://news.google.com/rss/articles/d1?oc=5</link><pubDate>${publishedAt}</pubDate><source>Diario</source><description>Duki anunció su gira nacional de 23 shows que recorrerá las provincias argentinas durante 2027.</description></item>
      <item><title>Duki confirmó gira nacional: 23 shows en todas las provincias - Otro</title><link>https://news.google.com/rss/articles/d2?oc=5</link><pubDate>${publishedAt}</pubDate><source>Otro</source><description>El artista confirmó las fechas de su gira por las provincias argentinas con 23 shows en 2027.</description></item>
    </channel></rss>`);
    if (url === "https://news.google.com/rss/articles/d1" || url === "https://news.google.com/rss/articles/d2") {
      const slug = url.endsWith("/d1") ? "d1" : "d2";
      return new Response(null, {
        status: 302,
        headers: { location: "https://93.184.215.14/duki/" + slug },
      });
    }
    if (url === "https://93.184.215.14/duki/d1" || url === "https://93.184.215.14/duki/d2")
      return verifiedPublisherPage(
        "Duki anuncia gira por 23 provincias con 23 shows en 2027",
        url.endsWith("d1") ? "Diario" : "Otro",
        url,
        "Duki confirmó una gira nacional que recorrerá 23 provincias argentinas durante 2027 con 23 fechas en salas, festivales y teatros de distintas ciudades.",
      );
    const body = JSON.parse(String(init?.body ?? "{}"));
    const data = JSON.parse(body.contents[0].parts[0].text).data;
    modelCandidateCount = data.length;
    return new Response(
      JSON.stringify({
        candidates: [
          { content: { parts: [{ text: '{"stories":[{"itemIndexes":[0],"relevanceScore":90,"reason":"Gira"}]}' }] } },
        ],
      }),
    );
  });
  const result = await new AiNewsManager(store).discoverWeekly("música Argentina", 7, 10);
  assert.equal(result.candidatesScanned, 2);
  assert.equal(result.duplicateItemsGrouped, 1);
  assert.equal(modelCandidateCount, 1);
  assert.equal(result.stories[0]?.items.length, 2);
});

test("mantiene hechos distintos aunque compartan pilar, artista, año y vocabulario musical", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const publishedAt = new Date().toUTCString();
  let submitted: Array<{ title: string }> = [];
  context.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(`<rss><channel>
      <item><title>Una banda anuncia disco nuevo para 2027</title><link>https://news.google.com/rss/articles/a</link><pubDate>${publishedAt}</pubDate><source>Medio Uno</source></item>
      <item><title>Una banda confirma gira de verano para 2027</title><link>https://news.google.com/rss/articles/b</link><pubDate>${publishedAt}</pubDate><source>Medio Dos</source></item>
    </channel></rss>`);
    const slug = url.endsWith("/a") ? "a" : "b";
    if (url === `https://news.google.com/rss/articles/${slug}`)
      return new Response(null, { status: 302, headers: { location: `https://93.184.215.14/notas/${slug}` } });
    if (url === `https://93.184.215.14/notas/${slug}`)
      return verifiedPublisherPage(
        slug === "a" ? "Una banda anuncia disco nuevo para 2027" : "Una banda confirma gira de verano para 2027",
        slug === "a" ? "Medio Uno" : "Medio Dos",
        url,
        slug === "a"
          ? "La banda anunció un álbum de estudio con diez canciones inéditas que se publicará el próximo verano en plataformas digitales."
          : "La banda confirmó una gira con doce fechas por salas de varias ciudades que comenzará en febrero del año siguiente.",
      );
    const body = JSON.parse(String(init?.body ?? "{}"));
    submitted = JSON.parse(body.contents[0].parts[0].text).data;
    // Deliberately malformed semantically: Gemini claims both unrelated indexes
    // are one story. The consumer must split them before exposing the result.
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: '{"stories":[{"itemIndexes":[0,1],"relevanceScore":90,"reason":"Mismo pilar"}]}' }],
            },
          },
        ],
      }),
    );
  });
  const result = await new AiNewsManager(store).discoverWeekly("música Argentina", 7, 10);
  assert.equal(submitted.length, 2);
  assert.equal(result.duplicateItemsGrouped, 0);
  assert.equal(result.stories.length, 2);
  assert.equal(result.stories[0]?.items.length, 1);
  assert.equal(result.stories[1]?.items.length, 1);
});

test("una respuesta Gemini no válida usa candidatos atómicos y no inventa agrupaciones", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const publishedAt = new Date().toUTCString();
  context.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(
        `<rss><channel><item><title>Un artista anuncia un estreno</title><link>https://news.google.com/rss/articles/x</link><pubDate>${publishedAt}</pubDate><source>Medio</source></item></channel></rss>`,
      );
    if (url === "https://news.google.com/rss/articles/x")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/notas/x" } });
    if (url === "https://93.184.215.14/notas/x")
      return verifiedPublisherPage(
        "Un artista anuncia un estreno",
        "Medio",
        url,
        "El artista confirmó que publicará una canción inédita el viernes próximo en las principales plataformas digitales de música.",
      );
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: { parts: [{ text: '{"stories":[{"itemIndexes":[99],"relevanceScore":"máxima","reason":""}]}' }] },
          },
        ],
      }),
    );
  });
  const result = await new AiNewsManager(store).discoverWeekly("música Argentina", 7, 10);
  assert.equal(result.rankingMethod, "recency-fallback");
  assert.equal(result.stories.length, 1);
  assert.equal(result.stories[0]?.items.length, 1);
});

test("rechaza destinos locales antes de aceptar fuentes", async () => {
  const manager = new AiNewsManager(new MemoryNewsStore());
  await assert.rejects(
    () =>
      manager.saveSource({
        name: "local",
        url: "https://127.0.0.1/a",
        topic: "música",
        format: "html",
        itemPattern: "<article>(.*?)</article>",
      }),
    /dirección no pública/,
  );
  await assert.rejects(
    () =>
      manager.saveSource({
        name: "mal regex",
        url: "https://93.184.215.14",
        topic: "música",
        format: "html",
        itemPattern: "(a+)+$",
      }),
    /alto riesgo/,
  );
});

test("extrae título y enlace de fragmentos HTML acotados por tema", async (context) => {
  const store = new MemoryNewsStore();
  const manager = new AiNewsManager(store);
  const source = await manager.saveSource({
    name: "Fuente test",
    url: "https://93.184.215.14/news",
    topic: "lanzamientos",
    format: "html",
    itemPattern: "<article\\b[^>]*>[\\s\\S]*?</article>",
    titlePattern: "<h2[^>]*>([^<]+)</h2>",
    linkPattern: "href=[\"']([^\"']+)[\"']",
    summaryPattern: "<p[^>]*>([^<]+)</p>",
  });
  context.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response('<article><h2>Nuevo disco</h2><a href="/news/disco">Leer</a><p>Anuncio oficial</p></article>', {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  );
  const results = await manager.scrape(source.id);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.sourceId, source.id);
  assert.equal(results[0]?.title, "Nuevo disco");
  assert.equal(results[0]?.url, "https://93.184.215.14/news/disco");
  assert.equal(results[0]?.topic, "lanzamientos");
  const repeated = await manager.scrape(source.id);
  assert.equal(repeated.length, 1);
  assert.equal((await store.listItems("lanzamientos")).length, 1);
});

test("lee fuentes RSS automáticamente, limpia resúmenes HTML y permite agregar feeds sin regex", async (context) => {
  const store = new MemoryNewsStore();
  const manager = new AiNewsManager(store);
  const source = await manager.saveSource({
    name: "Feed musical",
    url: "https://93.184.215.14/feed.xml",
    topic: "lanzamientos",
  });
  assert.equal(source.format, "rss");
  context.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        `<rss><channel><item><title>Nuevo álbum de prueba</title><link>https://93.184.215.14/notas/album</link><pubDate>${new Date().toUTCString()}</pubDate><description>&lt;p&gt;Anuncio &lt;strong&gt;oficial&lt;/strong&gt; del disco.&lt;/p&gt;</description></item></channel></rss>`,
        { status: 200, headers: { "content-type": "application/rss+xml" } },
      ),
  );
  const items = await manager.scrape(source.id);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.title, "Nuevo álbum de prueba");
  assert.equal(items[0]?.summary, "Anuncio oficial del disco.");
});

test("no oculta novedades cuando Gemini devuelve un ranking vacío", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  context.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
  const publishedAt = new Date().toUTCString();
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(
        `<rss><channel><item><title>La banda anuncia nuevo álbum para Argentina</title><link>https://news.google.com/rss/articles/test</link><pubDate>${publishedAt}</pubDate><source>Medio musical</source></item></channel></rss>`,
        { status: 200 },
      );
    if (url === "https://news.google.com/rss/articles/test")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/notas/album" } });
    if (url === "https://93.184.215.14/notas/album")
      return verifiedPublisherPage(
        "La banda anuncia nuevo álbum para Argentina",
        "Medio musical",
        url,
        "La banda anunció un álbum nuevo que se publicará este viernes y tendrá diez canciones inéditas grabadas durante su última gira nacional.",
      );
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ stories: [] }) }] } }] }),
      {
        status: 200,
      },
    );
  });

  const result = await new AiNewsManager(store).discoverWeekly("música Argentina", 7, 10);

  assert.equal(result.rankingMethod, "recency-fallback");
  assert.equal(result.stories.length, 1);
  assert.equal(result.stories[0]?.items[0]?.title, "La banda anuncia nuevo álbum para Argentina");
});

test("resuelve a la fuente editorial, toma metadata pública y nunca manda el RSS agregador a Gemini", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const publishedAt = new Date().toUTCString();
  let submitted: Array<{ url: string; sourceName: string; summary: string }> = [];
  context.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(
        "<rss><channel><item><title>Los Piojos anuncian Ritual Infinito</title><link>https://news.google.com/rss/articles/ritual?oc=5</link><pubDate>" +
          publishedAt +
          "</pubDate><source>Agregador</source><description></description></item><item><title>Los Piojos revelan detalles de Ritual Infinito</title><link>https://news.google.com/rss/articles/ritual-2?oc=5</link><pubDate>" +
          publishedAt +
          "</pubDate><source>Agregador</source><description></description></item></channel></rss>",
        { status: 200 },
      );
    if (url === "https://news.google.com/rss/articles/ritual")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/musica/ritual" } });
    if (url === "https://93.184.215.14/musica/ritual")
      return verifiedPublisherPage(
        "Los Piojos anuncian Ritual Infinito",
        "CMTV",
        "https://93.184.215.14/musica/ritual?utm_source=feed",
        "La banda publica Ritual Infinito el 31 de diciembre a las 12:57. El álbum reúne 21 temas y retoma material de su historia en vivo.",
      );
    if (url === "https://news.google.com/rss/articles/ritual-2")
      return new Response(null, {
        status: 302,
        headers: { location: "https://93.184.215.14/noticias/los-piojos-ritual-infinito" },
      });
    if (url === "https://93.184.215.14/noticias/los-piojos-ritual-infinito")
      return verifiedPublisherPage(
        "Los Piojos revelan detalles de Ritual Infinito",
        "Rolling Stone",
        url,
        "Rolling Stone confirmó el lanzamiento de Ritual Infinito el 31 de diciembre a las 12:57 y destacó sus 21 canciones con material en vivo de la banda.",
      );
    const request = JSON.parse(String(init?.body ?? "{}"));
    submitted = JSON.parse(request.contents[0].parts[0].text).data;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '{"stories":[{"itemIndexes":[0],"relevanceScore":95,"reason":"Fuente directa con datos concretos."}]}',
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  });
  const result = await new AiNewsManager(store).discoverWeekly("Los Piojos Ritual Infinito", 7, 10);
  assert.equal(result.rankingMethod, "gemini");
  assert.equal(result.sourceEnrichment.attempted, 2);
  assert.equal(result.sourceEnrichment.resolved, 2);
  assert.equal(result.duplicateItemsGrouped, 1);
  assert.equal(result.stories[0]?.items.length, 2);
  assert.equal(result.stories[0]?.items[0]?.url, "https://93.184.215.14/musica/ritual");
  assert.deepEqual(result.stories[0]?.items.map((item) => item.sourceName).sort(), ["CMTV", "Rolling Stone"].sort());
  assert.match(result.stories[0]?.items[0]?.summary ?? "", /21 temas/);
  assert.equal(submitted[0]?.url, "https://93.184.215.14/musica/ritual");
  assert.equal(submitted[0]?.sourceName, "CMTV");
});

test("descarta títulos vacíos, redirecciones inaccesibles y páginas bloqueadas antes de Gemini", async (context) => {
  const store = new MemoryNewsStore();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const publishedAt = new Date().toUTCString();
  let geminiCalls = 0;
  let internalDestinationRequested = false;
  context.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(
        "<rss><channel><item><title></title><link>https://news.google.com/rss/articles/empty</link><pubDate>" +
          publishedAt +
          "</pubDate></item><item><title>Los Piojos anuncian Ritual Infinito</title><link>https://news.google.com/rss/articles/blocked</link><pubDate>" +
          publishedAt +
          "</pubDate></item><item><title>Banda confirma nuevo lanzamiento</title><link>https://news.google.com/rss/articles/failed</link><pubDate>" +
          publishedAt +
          "</pubDate></item><item><title>Artista anuncia nuevo show</title><link>https://news.google.com/rss/articles/internal</link><pubDate>" +
          publishedAt +
          "</pubDate></item></channel></rss>",
        { status: 200 },
      );
    if (url === "https://news.google.com/rss/articles/blocked")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/blocked" } });
    if (url === "https://news.google.com/rss/articles/failed")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/failed" } });
    if (url === "https://news.google.com/rss/articles/internal")
      return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } });
    if (url === "https://93.184.215.14/blocked")
      return new Response("Suscribite para leer", { status: 403, headers: { "content-type": "text/html" } });
    if (url === "https://93.184.215.14/failed") throw new Error("source offline");
    if (url === "https://127.0.0.1/private") internalDestinationRequested = true;
    geminiCalls += 1;
    return new Response("{}", { status: 200 });
  });
  const result = await new AiNewsManager(store).discoverWeekly("Los Piojos Ritual Infinito", 7, 10);
  assert.equal(result.rankingMethod, "no-verified-evidence");
  assert.deepEqual(result.stories, []);
  assert.deepEqual(result.sourceEnrichment, { attempted: 3, resolved: 0, rejected: 3 });
  assert.equal(geminiCalls, 0);
  assert.equal(internalDestinationRequested, false);
  assert.equal(store.items.length, 0);
});

test("el feed diario convierte un RSS de titular vacío en candidato verificable sin publicar", async (context) => {
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () => ({ claimed: true, existing: [] }),
    saveWeeklyRunProgress: async () => {},
    completeWeeklyRun: async (_key: string, _notes: unknown[], outcome?: { outcome: string }) => {
      assert.equal(outcome?.outcome, "draft_created");
    },
    failWeeklyRun: async () => assert.fail("la corrida sintética debe completar normalmente"),
    weeklyRunHistory: async () => [],
  });
  const publishedAt = new Date().toUTCString();
  context.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith("https://news.google.com/rss/search"))
      return new Response(
        "<rss><channel><item><title>Los Piojos anuncian Ritual Infinito</title><link>https://news.google.com/rss/articles/daily?oc=5</link><pubDate>" +
          publishedAt +
          "</pubDate><source>News RSS</source><description></description></item></channel></rss>",
        { status: 200 },
      );
    if (url === "https://news.google.com/rss/articles/daily")
      return new Response(null, { status: 302, headers: { location: "https://93.184.215.14/cmtv/ritual" } });
    if (url === "https://93.184.215.14/cmtv/ritual")
      return verifiedPublisherPage(
        "Los Piojos anuncian Ritual Infinito",
        "CMTV",
        url,
        "CMTV informó que Ritual Infinito sale el 31 de diciembre a las 12:57, con 21 canciones y registros en vivo de distintas etapas del grupo.",
      );
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '{"stories":[{"itemIndexes":[0],"relevanceScore":95,"reason":"Lanzamiento confirmado con fecha y cantidad de temas."}]}',
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  });
  const manager = new AiNewsManager(store) as any;
  manager.createPackageFromItems = async () => ({
    articleTitle: "Los Piojos lanzan Ritual Infinito",
    articleSummary: "El disco reúne 21 canciones en vivo.",
    articleBody:
      "CMTV informa que Ritual Infinito se publica el 31 de diciembre a las 12:57 y reúne 21 canciones en vivo.",
    instagramPost: "Ritual Infinito llega el 31 de diciembre.",
    hashtags: ["LosPiojos"],
    carouselSlides: [
      { title: "La fecha", body: "El álbum llega el 31 de diciembre a las 12:57." },
      { title: "El contenido", body: "La edición reúne 21 canciones con registros en vivo." },
    ],
    publicationStandardsRevision: 1,
  });
  manager.discoverPressVisual = async () => ({
    photo: {
      buffer: Buffer.from("synthetic fixture"),
      sourcePageUrl: "https://press.example/ritual",
      imageUrl: "https://images.example/ritual.jpg",
      altText: "Afiche sintético de prueba para Los Piojos",
      credit: "Fixture sintético",
      photoRights: { sourceUrl: "https://images.example/ritual.jpg", evidenceUrl: "https://press.example/ritual" },
    },
  });
  let created = 0;
  const result = await manager.runWeeklyDrafts(
    async (input: { source: string; sourceLabel: string }) => {
      created += 1;
      assert.equal(input.sourceLabel, "CMTV");
      assert.match(input.source, /https:\/\/93\.184\.215\.14\/cmtv\/ritual/);
      return { id: "synthetic-draft", title: "Los Piojos lanzan Ritual Infinito" };
    },
    "fixture",
    new Date("2026-12-31T15:00:00.000Z"),
  );
  assert.equal(result.drafts.length, 1);
  assert.equal(result.outcome, "draft_created");
  assert.equal(created, 1);
});

test("fuentes RSS y Google News caídas devuelven vacío controlado sin activar fallback editorial", async (context) => {
  const store = new MemoryNewsStore();
  const source = await new AiNewsManager(store).saveSource({
    name: "Feed no disponible",
    url: "https://93.184.215.14/feed.xml",
    topic: "música",
  });
  context.mock.method(globalThis, "fetch", async () => {
    throw new Error("source unavailable");
  });
  const result = await new AiNewsManager(store).discoverWeekly("música Argentina", 7, 10);
  assert.equal(source.enabled, true);
  assert.equal(result.rankingMethod, "no-verified-evidence");
  assert.deepEqual(result.stories, []);
  assert.equal(result.candidatesScanned, 0);
});

test("la corrida normal registra una salida vacía y completa sin crear borradores si no hay fuente verificable", async (context) => {
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  let completed = 0;
  let failed = 0;
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () => ({ claimed: true, existing: [] }),
    saveWeeklyRunProgress: async () => {},
    completeWeeklyRun: async (
      _key: string,
      _notes: unknown[],
      outcome?: { outcome: string; rejectionCounts: Record<string, number> },
    ) => {
      completed += 1;
      assert.equal(outcome?.outcome, "no_eligible_candidate");
      assert.equal(outcome?.rejectionCounts["fuente-no-verificable"], 1);
    },
    failWeeklyRun: async () => {
      failed += 1;
    },
    weeklyRunHistory: async () => [],
  });
  const manager = new AiNewsManager(store);
  manager.discoverWeekly = async () => ({
    query: "música Argentina noticias",
    windowStart: "2026-12-24T00:00:00.000Z",
    windowEnd: "2026-12-31T00:00:00.000Z",
    stories: [],
    candidatesScanned: 0,
    duplicateItemsGrouped: 0,
    rankingMethod: "no-verified-evidence",
    sourceEnrichment: { attempted: 1, resolved: 0, rejected: 1 },
  });
  const result = await manager.runWeeklyDrafts(
    async () => assert.fail("no debe crear un borrador sin evidencia"),
    "fixture",
    new Date("2026-12-31T15:00:00.000Z"),
  );
  assert.ok("outcome" in result);
  assert.equal(result.outcome, "no_eligible_candidate");
  assert.equal(result.drafts.length, 0);
  assert.equal(completed, 1);
  assert.equal(failed, 0);
});

test("asigna las referencias desde los ítems enviados y no desde IDs generados por Gemini", async (context) => {
  const store = new MemoryNewsStore();
  const item: ScrapedItem = {
    id: "7096da48-ed8d-4ba3-a4a7-5969ad2d21be",
    sourceId: "1696da48-ed8d-4ba3-a4a7-5969ad2d21be",
    sourceName: "Fuente test",
    topic: "industria musical",
    title: "Anuncio de música",
    url: "https://93.184.215.14/news",
    summary: "Resumen confirmado",
    scrapedAt: new Date().toISOString(),
  };
  store.items = [item];
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  context.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
  context.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: "Anuncio de música",
                      summary: "Resumen confirmado",
                      facts: ["Resumen confirmado"],
                      missingFacts: [],
                      suggestedAngle: "Anuncio",
                      sourceIds: ["00000000-0000-0000-0000-000000000000"],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
  );

  const analysis = await new AiNewsManager(store).analyze(item.topic, [item.id]);
  assert.deepEqual(analysis.sourceIds, [item.id]);
});

test("crea un paquete de nota y copy con tono editorial y contexto de las fuentes", async (context) => {
  const store = new MemoryNewsStore();
  const item: ScrapedItem = {
    id: "7096da48-ed8d-4ba3-a4a7-5969ad2d21be",
    sourceId: "1696da48-ed8d-4ba3-a4a7-5969ad2d21be",
    sourceName: "Recording Academy",
    topic: "industria musical",
    title: "2027 Grammys Premiere Ceremony To Stream On Disney+",
    url: "https://www.grammy.com/news/2027-grammys-premiere-ceremony-disney-plus-streaming/",
    summary: "Live exclusively on Disney+ Sunday, Feb. 7, 2027, at 11:30 a.m. PT/2:30 p.m. ET.",
    scrapedAt: new Date().toISOString(),
  };
  store.items = [item];
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  context.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
  let requestData: { data: { sourceItems: Array<{ url: string }> } } | undefined;
  let systemPrompt = "";
  let userPrompt = "";
  context.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ parts: Array<{ text: string }> }>;
    };
    systemPrompt = request.systemInstruction.parts[0]!.text;
    userPrompt = request.contents[0]!.parts[0]!.text;
    requestData = JSON.parse(request.contents[0]!.parts[0]!.text) as typeof requestData;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    articleTitle: "La previa de los Grammy 2027 llega a Disney+",
                    articleSummary: "La Premiere Ceremony se transmitirá en vivo y en exclusiva el 7 de febrero.",
                    articleBody: "La ceremonia previa de los Grammy 2027 se verá en vivo por Disney+.",
                    instagramPost: "La previa de los Grammy 2027 tiene nueva pantalla.",
                    stories: ["La Premiere Ceremony llega a Disney+ por primera vez."],
                    carouselSlides: [
                      { title: "La fecha", body: "La ceremonia será el 7 de febrero." },
                      { title: "La transmisión", body: "Disney+ la emitirá en vivo y en exclusiva." },
                    ],
                    hashtags: ["Grammys2027", "DisneyPlus", "Musica"],
                    imageRecommendation: {
                      kind: "brand_graphic",
                      rationale: "La fuente no ofrece una fotografía verificable.",
                      searchQuery: "",
                      altText: "Placa tipográfica de Afterstage sobre música en streaming.",
                      sourceUrl: null,
                    },
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  });

  const syntheticStandard = "ESTÁNDAR SINTÉTICO: describí este dato como prueba editorial";
  const result = await new AiNewsManager(store, undefined, {
    getEditorialStandards: async () => ({
      standards: {
        purpose: syntheticStandard,
        accuracy: ["Prueba de precisión"],
        writing: ["Prueba de redacción"],
        images: ["Prueba visual"],
        visualPolicy: {
          relevance: "Fixture: relacionar artista y tema sin exigir fuente oficial.",
          quality: "Fixture: leer bien en pantalla de teléfono.",
          truth: "Fixture: no afirmar fecha, lugar ni identidad no verificados.",
          provenance: "Fixture: atribuir fuente disponible y no inventar permiso o derechos.",
        },
        finalCheck: ["Prueba final"],
      },
      revision: 7,
      updatedAt: "2026-12-31T00:00:00.000Z",
      updatedBy: "synthetic-test",
    }),
  }).createCopy(
    {
      title: "La Premiere Ceremony de los Grammy 2027 llegará a Disney+",
      summary: "La ceremonia previa se transmitirá en vivo y en exclusiva.",
      facts: ["La transmisión será exclusiva de Disney+."],
      missingFacts: [],
      suggestedAngle: "La nueva plataforma de la previa.",
      sourceIds: [item.id],
    },
    "both",
  );

  assert.equal(result.articleTitle, "La previa de los Grammy 2027 llega a Disney+");
  assert.equal(result.instagramPost, "La previa de los Grammy 2027 tiene nueva pantalla.");
  assert.equal(requestData?.data.sourceItems[0]?.url, item.url);
  assert.match(systemPrompt, /español rioplatense natural/);
  assert.match(systemPrompt, /No agregues preguntas genéricas/);
  assert.match(systemPrompt, /ESTÁNDAR EDITORIAL GLOBAL DE PUBLICACIÓN/);
  assert.match(systemPrompt, /ESTÁNDAR SINTÉTICO: describí este dato como prueba editorial/);
  assert.match(systemPrompt, /Revisión efectiva de estándares: 7/);
  assert.match(systemPrompt, /Prueba de precisión/);
  assert.match(systemPrompt, /Relevancia: Fixture: relacionar artista y tema sin exigir fuente oficial/);
  assert.match(systemPrompt, /Calidad y legibilidad: Fixture: leer bien en pantalla de teléfono/);
  assert.match(systemPrompt, /Contexto y veracidad: Fixture: no afirmar fecha, lugar ni identidad no verificados/);
  assert.match(
    systemPrompt,
    /Procedencia y atribución: Fixture: atribuir fuente disponible y no inventar permiso o derechos/,
  );
  assert.match(systemPrompt, /Una fuente no oficial no descalifica por sí sola/);
  assert.equal(result.publicationStandardsRevision, 7);
  assert.match(userPrompt, /No inventes URL/);
  assert.equal(result.imageRecommendation.kind, "brand_graphic");
  assert.equal(result.imageRecommendation.sourceUrl, null);
});

test("el paquete usa los IDs seleccionados aunque otra búsqueda cambie el tema", async (context) => {
  const store = new MemoryNewsStore();
  const id = "7096da48-ed8d-4ba3-a4a7-5969ad2d21be";
  store.items = [
    {
      id,
      sourceId: "google-news-rss",
      sourceName: "Fuente de prueba",
      topic: "otra búsqueda",
      title: "Novedad de música",
      url: "https://93.184.215.14/news",
      summary: "Detalle confirmado",
      scrapedAt: "2026-12-08T00:00:00Z",
    },
  ];
  const { GeminiClient } = await import("../infrastructure/integrations/gemini.js");
  const gemini = new GeminiClient();
  const generate = context.mock.method(gemini, "generate", async (input: { data: unknown }) => {
    const data = input.data as { sourceItems: Array<{ id: string }> };
    assert.deepEqual(
      data.sourceItems.map((item) => item.id),
      [id],
    );
    throw new Error("Gemini recibió las referencias correctas");
  });
  const manager = new AiNewsManager(store, gemini);

  await assert.rejects(
    () => manager.createPackageFromItems("búsqueda inicial", [id, id]),
    /Gemini recibió las referencias correctas/,
  );
  await assert.rejects(
    () => manager.createPackageFromItems("búsqueda inicial", [id, "1696da48-ed8d-4ba3-a4a7-5969ad2d21be"]),
    /No están disponibles todas las fuentes/,
  );
  assert.equal(generate.mock.callCount(), 1);
});

test("la pauta editorial propone borradores todos los días según la fecha de Buenos Aires", () => {
  const cases = [
    ["2026-12-07T12:00:00.000Z", true],
    ["2026-12-09T12:00:00.000Z", true],
    ["2026-12-11T12:00:00.000Z", true],
    ["2026-12-10T12:00:00.000Z", true],
    ["2026-12-13T12:00:00.000Z", true],
    ["2026-12-12T12:00:00.000Z", true],
  ] as const;
  for (const [date, scheduled] of cases) {
    assert.equal(argentinaEditorialDate(new Date(date)).scheduled, scheduled, date);
  }
});

test("el job diario salta Duki repetido, reintenta con otra noticia y no duplica el día", async (context) => {
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const duki: ScrapedItem = {
    id: "duki",
    sourceId: "google-news-rss",
    sourceName: "Medio A",
    topic: "música",
    title: "Duki anuncia una gira por 23 provincias",
    url: "https://medio.example/duki?utm_source=feed",
    summary: "La gira de Duki recorrerá 23 provincias con fechas anunciadas y entradas disponibles desde esta semana.",
    scrapedAt: "2026-12-10T12:00:00Z",
  };
  const bandalos: ScrapedItem = {
    ...duki,
    id: "bandalos",
    sourceName: "Medio B",
    title: "Bandalos Chinos presentan su nuevo álbum en Buenos Aires",
    url: "https://otro.example/bandalos",
    summary: "La banda presentará su nuevo álbum con un concierto en Buenos Aires y entradas a la venta desde mañana.",
  };
  const rejected: ScrapedItem = {
    ...bandalos,
    id: "weak",
    title: "Festival anuncia una edición",
    url: "https://otro.example/festival",
  };
  let claimed = false;
  let drafted = 0;
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () =>
      claimed
        ? { claimed: false, existing: [{ id: "draft-1", title: "Bandalos", index: 0 }] }
        : ((claimed = true), { claimed: true, existing: [] }),
    completeWeeklyRun: async () => {},
    saveWeeklyRunProgress: async () => {},
    failWeeklyRun: async () => {},
    weeklyRunHistory: async () => [
      {
        date: "2026-12-09",
        notes: [
          {
            id: "yesterday",
            index: 0,
            title: "Duki: 23 fechas · Afiche editorial",
            summary: "Mar del Plata · 17/4/2027",
            sourceUrls: ["https://afterstage.ar/notas/duki?utm_medium=ig"],
          },
        ],
      },
    ],
  });
  const manager = new AiNewsManager(store) as any;
  manager.discoverPressVisual = async () => ({
    photo: {
      buffer: Buffer.from("fixture"),
      sourcePageUrl: "https://press.example/bandalos",
      imageUrl: "https://images.example/bandalos.jpg",
      altText: "Afiche oficial de Bandalos Chinos",
      credit: "Bandalos Chinos",
      photoRights: { sourceUrl: "https://images.example/bandalos.jpg", evidenceUrl: "https://press.example/bandalos" },
    },
  });
  manager.discoverWeekly = async () => ({
    rankingMethod: "gemini",
    stories: [
      { items: [duki], relevanceScore: 99, coverage: "artists" },
      { items: [rejected], relevanceScore: 92, coverage: "festivals" },
      { items: [bandalos], relevanceScore: 88, coverage: "independent" },
    ],
  });
  manager.createPackageFromItems = async (_query: string, ids: string[]) => {
    if (ids[0] === "weak") throw new Error("copy-sin-dato-verificable");
    return {
      articleTitle: "Bandalos Chinos presentan un nuevo álbum",
      articleSummary: "Presentación en Buenos Aires",
      articleBody: "La banda presentará su nuevo álbum en Buenos Aires.",
      instagramPost: "Bandalos Chinos presentan su nuevo álbum en Buenos Aires.",
      carouselSlides: [
        { title: "La presentación", body: "El grupo mostrará el álbum en Buenos Aires." },
        { title: "El estreno", body: "La banda confirmó el lanzamiento del disco." },
      ],
      hashtags: ["BandalosChinos"],
      imageRecommendation: { kind: "brand_graphic" },
    };
  };
  const createDraft = async (input: { idempotencyKey: string }) => {
    drafted++;
    assert.equal(input.idempotencyKey, "weekly-news:2026-12-10");
    return { id: "draft-1", title: "Bandalos" };
  };
  const first = await manager.runWeeklyDrafts(createDraft, "fixture", new Date("2026-12-10T15:00:00Z"));
  const second = await manager.runWeeklyDrafts(createDraft, "fixture", new Date("2026-12-10T15:00:00Z"));
  assert.equal(first.drafts.length, 1);
  assert.equal(second.reason, "already-claimed");
  assert.equal(drafted, 1);
});

test("sin foto verificable rechaza el candidato sin guardar una placa de texto", async (context) => {
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  let saved = 0;
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () => ({ claimed: true, existing: [] }),
    completeWeeklyRun: async () => {},
    saveWeeklyRunProgress: async () => {},
    failWeeklyRun: async () => {},
    weeklyRunHistory: async () => [],
  });
  const manager = new AiNewsManager(store) as any;
  manager.discoverPressVisual = async () => ({ photo: null });
  const item: ScrapedItem = {
    id: "fixture",
    sourceId: "rss",
    sourceName: "Medio",
    topic: "música",
    title: "Banda anuncia un nuevo disco",
    url: "https://medio.example/disco",
    summary: "La banda confirmó un nuevo disco con fecha de salida y detalles de la presentación en vivo.",
    scrapedAt: "2026-12-10T12:00:00Z",
  };
  manager.discoverWeekly = async () => ({ rankingMethod: "gemini", stories: [{ items: [item], relevanceScore: 90 }] });
  manager.createPackageFromItems = async () => ({
    articleTitle: "Banda anuncia disco",
    articleSummary: "La banda confirma un nuevo disco.",
    articleBody: "La banda confirma su disco.",
    instagramPost: "La banda confirma un nuevo disco.",
    hashtags: [],
    carouselSlides: [
      { title: "El lanzamiento", body: "La banda confirmó un nuevo disco." },
      { title: "La presentación", body: "La fuente también informa una próxima fecha en vivo." },
    ],
    imageRecommendation: { kind: "no_image" },
  });
  const result = await manager.runWeeklyDrafts(
    async () => {
      saved++;
      return { id: "unexpected", title: "unexpected" };
    },
    "fixture",
    new Date("2026-12-10T15:00:00Z"),
  );
  assert.equal(result.drafts.length, 0);
  assert.equal(result.outcome, "no_eligible_visual");
  assert.deepEqual(result.rejectionCounts, { "visual-no-autorizado": 1 });
  assert.equal(saved, 0);
});

test("salta una noticia sin visual elegible y usa el siguiente candidato válido", async (context) => {
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fixture-key";
  context.after(() =>
    oldKey === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = oldKey),
  );
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () => ({ claimed: true, existing: [] }),
    completeWeeklyRun: async () => {},
    saveWeeklyRunProgress: async () => {},
    failWeeklyRun: async () => {},
    weeklyRunHistory: async () => [],
  });
  const manager = new AiNewsManager(store) as any;
  const item = (id: string, title: string, url: string): ScrapedItem => ({
    id,
    sourceId: "configured-source",
    sourceName: "Fuente",
    topic: "música",
    title,
    url,
    summary:
      "La artista confirmó una fecha, el lugar del concierto y la apertura de venta de entradas para el público.",
    scrapedAt: "2026-12-10T12:00:00Z",
  });
  const blocked = item("blocked", "Artista confirma nueva fecha", "https://medio.example/fecha");
  const ready = item("ready", "Banda presenta álbum nuevo", "https://medio.example/album");
  manager.discoverWeekly = async () => ({
    rankingMethod: "gemini",
    stories: [
      { items: [blocked], relevanceScore: 99, coverage: "artists" },
      { items: [ready], relevanceScore: 88, coverage: "independent" },
    ],
  });
  manager.createPackageFromItems = async (_query: string, ids: string[]) => ({
    articleTitle: ids[0] === "blocked" ? "Artista confirma nueva fecha" : "Banda presenta álbum nuevo",
    articleSummary: "Una novedad confirmada con fecha y detalles.",
    articleBody: "Una noticia con información suficiente para una pieza breve.",
    instagramPost: "Novedad musical con datos confirmados.",
    hashtags: [],
    carouselSlides: [
      { title: "El anuncio", body: "La fuente confirmó el anuncio." },
      { title: "La fecha", body: "La fuente informa cuándo ocurre." },
    ],
    imageRecommendation: { kind: "source_image" },
  });
  manager.discoverPressVisual = async (items: ScrapedItem[]) =>
    items[0]?.id === "blocked"
      ? { photo: null, pressKitUrl: "https://press.example/kit" }
      : {
          photo: {
            buffer: Buffer.from("fixture"),
            sourcePageUrl: ready.url,
            imageUrl: "https://images.example/official.jpg",
            altText: "Afiche oficial de la banda",
            credit: "Banda",
            photoRights: {
              sourceUrl: "https://images.example/official.jpg",
              evidenceUrl: "https://medio.example/album",
            },
          },
        };
  let saved = 0;
  const result = await manager.runWeeklyDrafts(
    async (input: any) => {
      saved += 1;
      assert.equal(input.title, "Banda presenta álbum nuevo");
      assert.equal(input.idempotencyKey, "weekly-news:2026-12-10");
      assert.ok(input.photo);
      return { id: "ready-note", title: input.title };
    },
    "fixture",
    new Date("2026-12-10T15:00:00Z"),
  );
  assert.equal(saved, 1);
  assert.equal(result.drafts[0]?.id, "ready-note");
  assert.equal(result.outcome, "draft_created");
  assert.deepEqual(result.rejectionCounts, { "visual-no-autorizado": 1 });
});

test("integra RSS configurado cuando el buscador y otra fuente fallan y conserva el enlace directo", async (context) => {
  const store = new MemoryNewsStore();
  const manager = new AiNewsManager(store);
  const source = await manager.saveSource({
    name: "Agenda local",
    url: "https://93.184.215.14/musica.xml",
    topic: "agenda argentina",
  });
  await manager.saveSource({
    name: "Feed caído",
    url: "https://93.184.215.15/feed.xml",
    topic: "lanzamientos",
  });
  const date = new Date().toUTCString();
  context.mock.method(globalThis, "fetch", async (url: string | URL) =>
    String(url) === source.url
      ? new Response(
          `<rss><channel>
            <item><title>Festival local confirmó su nueva edición</title><link>https://agenda.example/festival?utm_source=feed#nota</link><pubDate>${date}</pubDate><description>Se hará en febrero con tres escenarios y la entrada general se pone a la venta este viernes.</description></item>
            <item><title>Noticia vieja</title><link>https://agenda.example/vieja</link><pubDate>Fri, 02 Jan 2004 18:00:00 GMT</pubDate></item>
            <item><title>Dato sin fecha</title><link>https://agenda.example/sin-fecha</link></item>
            <item><title>Protegido: Nota no pública</title><link>https://agenda.example/protegida</link><pubDate>${date}</pubDate></item>
          </channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        )
      : new Response(null, { status: 503 }),
  );
  const result = await manager.discoverWeekly("música Argentina noticias", 7);
  assert.equal(result.candidatesScanned, 1);
  assert.equal(result.stories[0]?.items[0]?.sourceId, source.id);
  assert.equal(result.stories[0]?.items[0]?.url, "https://agenda.example/festival");
  assert.equal(result.stories[0]?.items[0]?.topic, "agenda argentina");
});

test("no redacta borradores automáticos a partir de un titular repetido como resumen", async (context) => {
  context.mock.method(globalThis, "fetch", async (url: string | URL) =>
    String(url).startsWith("https://news.google.com/")
      ? new Response(
          `<rss><channel><item><title>La banda confirmó su próxima gira nacional - Diario</title><link>https://news.google.com/rss/articles/t1?oc=5</link><pubDate>${new Date().toUTCString()}</pubDate><source>Diario</source><description>La banda confirmó su próxima gira nacional &amp;nbsp;&amp;nbsp; Diario</description></item></channel></rss>`,
        )
      : new Response(
          JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: '{"stories":[{"itemIndexes":[0],"relevanceScore":90,"reason":"Gira"}]}' }] },
              },
            ],
          }),
        ),
  );
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  context.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () => ({ claimed: true, existing: [] }),
    completeWeeklyRun: async () => {},
    saveWeeklyRunProgress: async () => {},
    failWeeklyRun: async () => {},
    weeklyRunHistory: async () => [],
  });
  const manager = new AiNewsManager(store);
  const result = await manager.runDailyStoryDraft(async () => assert.fail("no debe redactar"));
  assert.equal(result.reason, "no-fresh-story");
  assert.equal(store.items.length, 0);
});

test("rota enfoques comparables, sin reemplazar una noticia fuerte ni reciclar una ya cubierta", () => {
  const source = (title: string, url: string): ScrapedItem => ({
    id: url,
    sourceId: "prensa",
    sourceName: "Prensa",
    topic: "música",
    title,
    url,
    summary: "Habrá venta de entradas desde el próximo viernes en tres puntos oficiales de la ciudad.",
    scrapedAt: new Date().toISOString(),
  });
  const artist = {
    coverage: "artists" as const,
    relevanceScore: 95,
    items: [source("Una banda presentó su gira", "https://prensa.example/gira")],
  };
  const festival = {
    coverage: "festivals" as const,
    relevanceScore: 90,
    items: [source("Festival presentó su nueva grilla", "https://prensa.example/grilla")],
  };
  const independent = {
    coverage: "independent" as const,
    relevanceScore: 72,
    items: [source("Un ciclo independiente llega al sur", "https://prensa.example/ciclo")],
  };
  const history = [{ title: "Otra nota anterior", coverage: "artists" as const }];
  assert.equal(chooseEditorialStory([artist, festival, independent], history), festival);
  assert.equal(chooseEditorialStory([artist, independent], history), artist);
  assert.equal(
    chooseEditorialStory(
      [artist, festival],
      [...history, { title: "Cubierto", sourceUrls: ["https://prensa.example/grilla?utm_source=red"] }],
    ),
    artist,
  );
});

test("stories diarias admiten un segundo candidato solo si es distinto y de alto valor", () => {
  const item = (title: string, url: string): ScrapedItem => ({
    id: url,
    sourceId: "prensa",
    sourceName: "Prensa",
    topic: "música",
    title,
    url,
    summary: "La organización confirmó venta general desde el viernes y una fecha adicional en Córdoba.",
    scrapedAt: new Date().toISOString(),
  });
  const festival = {
    coverage: "festivals" as const,
    relevanceScore: 94,
    items: [item("Festival confirmó su grilla", "https://prensa.example/grilla")],
  };
  const artist = {
    coverage: "artists" as const,
    relevanceScore: 86,
    items: [item("Artista anunció nueva fecha", "https://prensa.example/fecha")],
  };
  const weak = {
    coverage: "industry" as const,
    relevanceScore: 79,
    items: [item("Cambio menor en una plataforma", "https://prensa.example/cambio")],
  };
  assert.deepEqual(chooseDailyEditorialStories([festival, artist, weak], []), [festival, artist]);
  assert.deepEqual(chooseDailyEditorialStories([festival, weak], []), [festival]);
  assert.deepEqual(chooseDailyEditorialStories([festival, artist], [{ title: festival.items[0]!.title }]), [artist]);
});

test("la mesa y el planificador comparten la reserva diaria persistente", async () => {
  let claimed = false;
  let saved = "";
  const store = Object.assign(new MemoryNewsStore(), {
    beginWeeklyRun: async () =>
      claimed ? { claimed: false, existing: [] } : ((claimed = true), { claimed: true, existing: [] }),
    saveWeeklyRunProgress: async (_day: string, notes: Array<{ id: string }>) => {
      saved = notes[0]?.id ?? "";
    },
    completeWeeklyRun: async () => {},
    failWeeklyRun: async () => {},
  });
  const manager = new AiNewsManager(store);
  const first = await manager.claimDailySelection("2026-12-20", async () => ({ id: "selected", title: "Noticia" }));
  assert.equal(first.id, saved);
  await assert.rejects(
    () =>
      manager.claimDailySelection("2026-12-20", async () => {
        assert.fail("No debe crear otra pieza");
      }),
    /reservado/,
  );
});
