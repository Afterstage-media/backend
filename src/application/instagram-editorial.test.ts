import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareInstagramEditorial } from "./instagram-editorial.js";
import { scheduleDueRecurringStories } from "./recurring-story-publisher.js";
import { ContentManager } from "./content-manager.js";
import { PressManager } from "./press-manager.js";
import { MemorySocialSeriesStore } from "../infrastructure/persistence/social-series.js";
import { MemorySocialTemplateStore } from "../infrastructure/persistence/social-templates.js";

test("rota una sola historia institucional y avanza una semana", async () => {
  const seriesStore = new MemorySocialSeriesStore();
  await seriesStore.init();
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const series = (await seriesStore.findBySlug("secuencia-afterstage-diaria"))!;
  await seriesStore.save({ ...series, nextRunAt: "2026-11-23" }, series.id);
  const calls: string[] = [];
  const manager = {
    scheduleRecurringStory: async ({ template }: Parameters<ContentManager["scheduleRecurringStory"]>[0]) =>
      calls.push(template.slug),
  } as unknown as ContentManager;
  const first = new Date("2026-11-23T15:05:00Z");
  assert.equal(await scheduleDueRecurringStories(manager, seriesStore, templates, first), 1);
  assert.equal(await scheduleDueRecurringStories(manager, seriesStore, templates, first), 0);
  assert.equal((await seriesStore.get(series.id))?.nextRunAt, "2026-11-30");
  assert.equal(await scheduleDueRecurringStories(manager, seriesStore, templates, new Date("2026-11-30T15:05:00Z")), 1);
  assert.notEqual(calls[0], calls[1]);
});

test("la agenda omite eventos cancelados y exige dos fechas con fuente", async () => {
  const manager = {
    store: { findByIdempotencyKey: async () => undefined },
  } as unknown as ContentManager;
  const press = {
    snapshot: async () => ({
      events: [
        { name: "A", status: "cancelled" },
        { name: "B", status: "planned", venue: "Sala", city: "Buenos Aires", url: "" },
        {
          name: "C",
          status: "planned",
          venue: "Sala",
          city: "Buenos Aires",
          url: "https://example.org/event",
          startsAt: "2026-11-25T23:00:00Z",
          dates: [],
        },
      ],
    }),
  } as unknown as PressManager;
  const result = await prepareInstagramEditorial(
    manager,
    press,
    new MemorySocialTemplateStore(),
    new Date("2026-11-24T15:00:00Z"),
  );
  assert.deepEqual(result, { result: "insufficient_agenda" });
});

test("el copy y las placas conservan fechas civiles y convierten instantes a Argentina", async () => {
  const rendered: Array<{ input: { instagramCopy: string }; slides: Array<{ title: string; body?: string }> }> = [];
  const manager = {
    store: { findByIdempotencyKey: async () => undefined },
    prepareEditorialGraphic: async (
      _template: unknown,
      input: { instagramCopy: string },
      slides: Array<{ title: string; body?: string }>,
    ) => {
      rendered.push({ input, slides });
      return { id: "agenda-draft" };
    },
  } as unknown as ContentManager;
  const press = {
    snapshot: async () => ({
      events: [
        {
          name: "Fecha civil",
          status: "planned",
          venue: "Sala A",
          city: "Buenos Aires",
          url: "https://example.org/civil",
          startsAt: "2026-12-12T00:00:00.000Z",
          datePrecision: "civil",
          dates: [],
        },
        {
          name: "Show con hora",
          status: "planned",
          venue: "Sala B",
          city: "Buenos Aires",
          url: "https://example.org/timed",
          startsAt: "2026-12-13T00:30:00.000Z",
          datePrecision: "instant",
          dates: [],
        },
      ],
    }),
  } as unknown as PressManager;
  const result = await prepareInstagramEditorial(
    manager,
    press,
    { findBySlug: async () => ({ slug: "agenda-mensual" }) } as any,
    new Date("2026-12-08T15:00:00.000Z"),
  );
  assert.deepEqual(result, { result: "draft", id: "agenda-draft" });
  assert.match(rendered[0]!.input.instagramCopy, /12 dic · Fecha civil/);
  assert.match(rendered[0]!.input.instagramCopy, /12 dic · Show con hora/);
  assert.equal(rendered[0]!.slides[1]!.body, "12 dic · Sala A · Buenos Aires");
  assert.equal(rendered[0]!.slides[2]!.body, "12 dic · Sala B · Buenos Aires");
});

test("la búsqueda automática usa una sola foto claramente coincidente y nunca publica", async () => {
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await findTemplateWithLayout(templates, "type-poster");
  assert.equal(template?.visualStyle.layout, "type-poster");
  const calls: unknown[] = [];
  const manager = {
    store: { findByIdempotencyKey: async () => undefined, list: async () => [article()] },
    searchPhotoCandidates: async () => [photo("Soda Stereo", ["Soda Stereo", "Buenos Aires"])],
    downloadOpenversePhoto: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "image/jpeg" }),
    createInstagramSocialPublication: async (...args: unknown[]) => {
      calls.push(args);
      return { id: "photo-draft" };
    },
    prepareEditorialGraphic: async () => {
      throw new Error("no debe usar fallback");
    },
  } as unknown as ContentManager;
  const result = await prepareInstagramEditorial(
    manager,
    {} as PressManager,
    templates,
    new Date("2026-11-26T15:00:00Z"),
  );
  assert.deepEqual(result, { result: "draft", id: "photo-draft", visual: "photo_pending_review" });
  const [input, , usedTemplate, key] = calls[0] as [any, string, any, string];
  assert.equal(usedTemplate.id, template?.id);
  assert.equal(key, "instagram-editorial:2026-11-26");
  assert.equal(input.slides.length, 1);
  assert.equal(input.slides[0].image.photoRights.documentaryPhotograph, false);
  assert.deepEqual(input.slides[0].image.photoRights.allowedUses, [
    "instagram",
    "commercial",
    "adaptation",
    "platform_sublicense",
  ]);
});

test("si Openverse no tiene una coincidencia clara conserva la placa tipográfica", async () => {
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const sourceArticle = article("Quilmes Rock anuncia una fecha", "quilmes-rock");
  const template = await findTemplateWithLayout(templates, "type-poster");
  assert.equal(template?.visualStyle.layout, "type-poster");
  let graphicCalls = 0;
  let fallbackCopy: Record<string, unknown> | undefined;
  const manager = {
    store: { findByIdempotencyKey: async () => undefined, list: async () => [sourceArticle] },
    searchPhotoCandidates: async () => [],
    downloadOpenversePhoto: async () => {
      throw new Error("no debería descargarse");
    },
    prepareEditorialGraphic: async (_template: unknown, copy: Record<string, unknown>) => {
      graphicCalls += 1;
      fallbackCopy = copy;
      return { id: "graphic-draft" };
    },
  } as unknown as ContentManager;
  const result = await prepareInstagramEditorial(
    manager,
    {} as PressManager,
    templates,
    new Date("2026-11-26T15:00:00Z"),
  );
  assert.deepEqual(result, { result: "draft", id: "graphic-draft" });
  assert.equal(graphicCalls, 1);
  assert.equal(fallbackCopy?.slug, "instagram-editorial-2026-11-26");
  assert.notEqual(fallbackCopy?.slug, sourceArticle.slug);
  assert.equal(fallbackCopy?.idempotencyKey, "instagram-editorial:2026-11-26");
});

test("el monitor propio evita hechos recientes en cola aunque tengan otro titular y sigue con otro artista", async () => {
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const duki = article(
    "Duki presenta su gira por las 23 provincias",
    "duki-gira",
    "https://afterstage.ar/notas/duki-gira?utm_source=ig",
  );
  const published = {
    ...article("Duki: 23 fechas, una sola gira", "duki-23"),
    status: "published",
    remoteIds: { instagram: "ig-1" },
  };
  const other = article("Bandalos Chinos anuncian nuevo álbum y fecha", "bandalos");
  const manager = {
    store: { findByIdempotencyKey: async () => undefined, list: async () => [published, duki, other] },
    searchPhotoCandidates: async () => [],
    prepareEditorialGraphic: async (_template: unknown, input: Record<string, unknown>) => ({ id: String(input.slug) }),
  } as unknown as ContentManager;
  const result = await prepareInstagramEditorial(
    manager,
    {} as PressManager,
    templates,
    new Date("2026-11-26T15:00:00Z"),
  );
  assert.deepEqual(result, { result: "draft", id: "instagram-editorial-2026-11-26" });
  assert.equal((await manager.store.list())[2]?.title, "Bandalos Chinos anuncian nuevo álbum y fecha");
});

function article(title = "Soda Stereo anuncia una fecha", slug = "soda-stereo", source = "https://press.example/soda") {
  return {
    id: "article-1",
    type: "article",
    status: "published",
    channels: ["website"],
    publishedAt: "2026-11-20T12:00:00Z",
    slug,
    title,
    summary: "La banda confirmó una fecha especial y compartió detalles del concierto para sus seguidores.",
    body: "Soda Stereo confirmó una fecha en Buenos Aires.",
    source,
    tags: ["Soda Stereo", "Novedades"],
    remoteIds: {},
    createdAt: "2026-11-20T12:00:00Z",
  } as any;
}

async function findTemplateWithLayout(
  templates: MemorySocialTemplateStore,
  layout: "photo-overlay" | "split-panel" | "type-poster",
) {
  const findBySlug = templates.findBySlug.bind(templates);
  templates.findBySlug = async (slug) => {
    const template = await findBySlug(slug);
    return template && slug === "noticia-musical"
      ? { ...template, visualStyle: { ...template.visualStyle, layout } }
      : template;
  };
  return templates.findBySlug("noticia-musical");
}

function photo(title: string, tags: string[]) {
  return {
    provider: "openverse" as const,
    id: title,
    title,
    imageUrl: "https://images.unsplash.com/photo",
    sourceUrl: "https://source.example/photo",
    creator: "Autora",
    creatorUrl: null,
    license: "by",
    licenseVersion: "4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    providerName: "Flickr",
    sourceName: "flickr",
    thumbnailUrl: null,
    width: 1200,
    height: 800,
    tags,
    rightsVerified: false as const,
  };
}
