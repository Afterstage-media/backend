import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AiNewsManager } from "../../application/ai-news-manager.js";
import type { ScrapedItem } from "../../domain/ai-news/types.js";
import { publicationRevisionFor } from "../../domain/content/publication-events.js";
import { ContentManager, instagramPhotoRightsReadiness } from "../../application/content-manager.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import { PressManager } from "../../application/press-manager.js";
import { ContentStore } from "../../infrastructure/persistence/content-store.js";
import { DirectoryStore } from "../../infrastructure/persistence/directory-store.js";
import { PressStore } from "../../infrastructure/persistence/press-store.js";
import { MediaAssetStore } from "../../infrastructure/persistence/media-assets.js";
import { MemorySocialTemplateStore } from "../../infrastructure/persistence/social-templates.js";
import { MemorySocialSeriesStore } from "../../infrastructure/persistence/social-series.js";
import { PlatformManager } from "../../application/platform-manager.js";
import { PlatformStore } from "../../infrastructure/persistence/platform-store.js";
import { MemoryEditorialCatalogStore } from "../../infrastructure/persistence/editorial-catalog-store.js";
import { createRemoteMcpServer } from "./remote.js";

const authInfo = (roles: string[]) => ({
  token: "test-token",
  clientId: "test-client",
  scopes: [
    "notes:read",
    "notes:write",
    "agenda:read",
    "agenda:write",
    "directory:read",
    "directory:write",
    "replacements:read",
    "voice:read",
    "voice:write",
    "instagram:publish",
    "instagram:delete",
    "instagram:metrics",
    "platform:read",
    "platform:write",
  ],
  extra: { userId: "editor-1", roles, permissions: [] as string[] },
});

test("MCP devuelve la misma selección semanal versionada y trazable", async (context) => {
  const directoryPath = await mkdtemp(path.join(os.tmpdir(), "afterstage-weekly-mcp-"));
  const previousDomains = process.env.AGENDA_VERIFIED_SOURCE_DOMAINS;
  process.env.AGENDA_VERIFIED_SOURCE_DOMAINS = "tickets.example.test=ticketing";
  context.after(async () => {
    await rm(directoryPath, { recursive: true, force: true });
    if (previousDomains === undefined) delete process.env.AGENDA_VERIFIED_SOURCE_DOMAINS;
    else process.env.AGENDA_VERIFIED_SOURCE_DOMAINS = previousDomains;
  });
  const manager = new ContentManager(new ContentStore(directoryPath));
  const press = new PressManager(new PressStore(directoryPath));
  const feed = {
    list: async () => [
      {
        id: "synthetic-event",
        name: "Show sintético",
        artist: "Banda sintética",
        venue: "Sala sintética",
        city: "Ciudad sintética",
        genres: ["Jazz"],
        startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        status: "planned" as const,
        organizerContactId: null,
        url: "https://tickets.example.test/show",
        source: "synthetic-feed",
        notes: "",
        sourceUpdatedAt: new Date().toISOString(),
      },
    ],
  };
  const server = createRemoteMcpServer(
    manager,
    press,
    new DirectoryManager(),
    ["editor"],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    feed,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: authInfo(["editor"]) });
  await server.connect(serverTransport);
  const client = new Client({ name: "weekly-agenda-contract", version: "1.0.0" });
  await client.connect(clientTransport);
  context.after(async () => {
    await client.close();
    await server.close();
  });

  const result = await client.callTool({ name: "seleccion_semanal_agenda", arguments: { days: 7 } });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const payload = result.structuredContent as {
    schemaVersion: string;
    selection: Array<{ trace: { eventId: string }; verification: { sourceType: string } }>;
  };
  assert.equal(payload.schemaVersion, "afterstage.weekly-music-agenda.v1");
  assert.equal(payload.selection[0]?.trace.eventId, "synthetic-event");
  assert.equal(payload.selection[0]?.verification.sourceType, "ticketing");
});

test("expone contratos de salida como objetos y aplica filtros, límites y roles MCP", async (context) => {
  const previousJwtSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "mcp-contract-idempotency-secret";
  context.after(() => {
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  });
  const directoryPath = await mkdtemp(path.join(os.tmpdir(), "afterstage-mcp-contract-"));
  const mediaPath = await mkdtemp(path.join(os.tmpdir(), "afterstage-mcp-contract-media-"));
  context.after(() => rm(directoryPath, { recursive: true, force: true }));
  context.after(() => rm(mediaPath, { recursive: true, force: true }));

  const manager = new ContentManager(
    new ContentStore(directoryPath),
    undefined,
    undefined,
    new MediaAssetStore(mediaPath, "https://afterstage.test"),
  );
  const press = new PressManager(new PressStore(directoryPath));
  const directory = new DirectoryManager(new DirectoryStore(directoryPath));
  const platform = new PlatformManager(new PlatformStore(directoryPath));
  const socialTemplates = new MemorySocialTemplateStore();
  await socialTemplates.init();
  const socialSeries = new MemorySocialSeriesStore();
  const editorialCatalogStore = new MemoryEditorialCatalogStore();
  const instagramCollaborators = {
    init: async () => undefined,
    list: async () => [],
    add: async () => {
      throw new Error("Not used in this contract test");
    },
    remove: async () => false,
    seedDefaultsOnce: async () => undefined,
  };

  const firstNote = await manager.create({ title: "Primera nota", body: "Contenido verificable" });
  await manager.create({ title: "Segunda nota", body: "Otro contenido verificable" });
  await press.createEvent({
    name: "Festival de prueba",
    genres: ["Rock"],
    artist: "Banda de prueba",
    city: "CABA",
    startsAt: "2099-11-01T20:00:00.000Z",
  });
  const replacement = await press.createReplacementSearch({
    title: "Fotógrafo para cobertura",
    profile: "photographer",
    city: "CABA",
    contactEmail: "redaccion@example.com",
  });
  await press.createReplacementApplication({
    searchId: replacement.id,
    applicantName: "Fotógrafa de prueba",
    applicantEmail: "foto@example.com",
    profile: "photographer",
  });
  await directory.create({
    kind: "band",
    name: "Banda de prueba",
    city: "CABA",
    emails: ["banda@example.com"],
    phones: ["+54 11 5555-0000"],
    contacts: [{ name: "Manager de prueba", email: "manager@example.com" }],
  });

  const server = createRemoteMcpServer(
    manager,
    press,
    directory,
    undefined,
    undefined,
    socialTemplates,
    undefined,
    instagramCollaborators,
    undefined,
    socialSeries,
    platform,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    editorialCatalogStore,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let currentAuth = authInfo(["editor"]);
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: currentAuth });
  await server.connect(serverTransport);
  const client = new Client({ name: "contract-test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        "incorporar_borrador_revision_ia",
        "preparar_borrador_instagram_revision_ia",
        "revisar_derechos_foto_ia_instagram",
        "obtener_catalogo_editorial",
        "configurar_fuente_editorial",
        "actualizar_radar_editorial",
        "listar_radar_editorial",
        "rankear_pool_editorial",
        "guardar_candidato_evergreen",
        "analizar_novedades_gemini",
        "crear_copy_gemini",
        "crear_paquete_novedad_gemini",
        "generar_borrador_novedad",
        "buscar_novedades_semana",
        "estado_automatizacion_novedades",
        "eliminar_fuente_novedades",
        "eliminar_publicacion_instagram",
        "registrar_retiro_manual_instagram",
        "verificar_retiro_instagram",
        "guardar_fuente_novedades",
        "listar_fuentes_novedades",
        "listar_novedades_scrapeadas",
        "scrapear_novedades",
        "actualizar_blacklist_correo",
        "actualizar_ruta_correo",
        "actualizar_nota",
        "agregar_imagenes_nota",
        "cambiar_estado_nota",
        "recuperar_fallo_publicacion",
        "crear_contacto",
        "crear_nota",
        "publicar_nota_instagram",
        "programar_extra_editorial_instagram",
        "recompartir_nota_instagram",
        "crear_ruta_correo",
        "eliminar_ruta_correo",
        "crear_evento",
        "buscar_directorio",
        "buscar_fotos_instagram",
        "consultar_borradores",
        "listar_cola_revision_ia",
        "corregir_lamina_instagram",
        "seleccionar_ordenar_medios_instagram",
        "crear_carrusel_instagram",
        "crear_grafica_tipografica_instagram",
        "crear_pieza_instagram",
        "crear_reporte_bug",
        "listar_reportes_bug",
        "listar_reportes_bug_admin",
        "resolver_reporte_bug",
        "resolver_revision_ia",
        "crear_serie_social",
        "actualizar_serie_social",
        "actualizar_evento",
        "actualizar_contacto_prensa",
        "actualizar_cobertura",
        "actualizar_busqueda_reemplazo",
        "listar_series_sociales",
        "crear_borrador_serie_social",
        "gestionar_acreditacion",
        "eliminar_evento",
        "crear_contacto_prensa",
        "eliminar_contacto_prensa",
        "eliminar_acreditacion",
        "crear_cobertura",
        "eliminar_cobertura",
        "ejecutar_seguimientos_prensa",
        "crear_busqueda_reemplazo",
        "eliminar_busqueda_reemplazo",
        "listar_postulaciones_reemplazo",
        "asignar_postulacion_reemplazo",
        "obtener_dossier_prensa",
        "actualizar_dossier_prensa",
        "enviar_acreditacion",
        "get_profile",
        "instagram_leer_mensajes",
        "instagram_listar_comentarios",
        "instagram_listar_conversaciones",
        "instagram_like_comentario",
        "instagram_responder_comentario",
        "instagram_responder_mensaje",
        "agregar_colaborador_confiable_instagram",
        "listar_agenda",
        "listar_colaboradores_confiables_instagram",
        "listar_conversaciones_correo",
        "listar_notas",
        "listar_plantillas_sociales",
        "obtener_estandares_publicaciones",
        "actualizar_estandares_publicaciones",
        "listar_rutas_correo",
        "leer_conversacion_correo",
        "responder_conversacion_correo",
        "obtener_estado_plataforma",
        "gestionar_operacion_plataforma",
        "listar_blacklist_correo",
        "listar_reemplazos",
        "modificar_nota",
        "actualizar_contacto",
        "analizar_crecimiento_instagram",
        "obtener_estadisticas",
        "obtener_nota",
        "obtener_versiones_deployadas",
        "obtener_voz_notero",
        "actualizar_voz_notero",
        "quitar_colaborador_confiable_instagram",
        "revisar_derechos_foto_instagram",
        "seleccion_semanal_agenda",
      ].sort(),
    );
    const catalog = await client.callTool({ name: "obtener_catalogo_editorial", arguments: {} });
    assert.equal(catalog.isError, undefined);
    const feed = {
      id: "fixture-feed",
      pillarId: "descubrimientos",
      name: "Fuente fixture",
      url: "https://example.org/rss",
      enabled: true,
      maxItems: 3,
      region: "Rosario",
      genre: "indie",
    };
    const configured = await client.callTool({ name: "configurar_fuente_editorial", arguments: { feed } });
    assert.equal(configured.isError, undefined);
    const deniedAuth = currentAuth;
    currentAuth = authInfo(["auditor"]);
    const denied = await client.callTool({
      name: "configurar_fuente_editorial",
      arguments: { feed: { ...feed, id: "denied" } },
    });
    assert.equal(denied.isError, true);
    currentAuth = deniedAuth;
    const radar = await client.callTool({ name: "listar_radar_editorial", arguments: { limit: 5 } });
    assert.equal(radar.isError, undefined);
    const instagramReplyTool = tools.tools.find((tool) => tool.name === "instagram_responder_mensaje");
    assert.deepEqual(
      ((instagramReplyTool?.inputSchema as { required?: string[] } | undefined)?.required ?? []).sort(),
      ["idempotencyKey", "message", "recipientId"],
    );
    const carouselTool = tools.tools.find((tool) => tool.name === "crear_carrusel_instagram");
    const publicationTool = tools.tools.find((tool) => tool.name === "crear_pieza_instagram");
    const seriesDraftTool = tools.tools.find((tool) => tool.name === "crear_borrador_serie_social");
    const socialCreationTools = [carouselTool, publicationTool, seriesDraftTool];
    if (socialCreationTools.some((tool) => !tool)) throw new Error("Falta una herramienta de borrador social");
    const presentSocialCreationTools = socialCreationTools.filter((tool) => tool !== undefined);
    for (const tool of presentSocialCreationTools) {
      assert.deepEqual(((tool.inputSchema as { required?: string[] }).required ?? []).includes("idempotencyKey"), true);
    }
    for (const tool of presentSocialCreationTools) {
      assert.equal((tool.annotations as { idempotentHint?: boolean } | undefined)?.idempotentHint, true);
    }
    for (const tool of [carouselTool, publicationTool])
      assert.ok((tool!.inputSchema as { properties?: Record<string, unknown> }).properties?.editorialMetadata);
    const template = (await socialTemplates.list({ status: "published", type: "carousel" }))[0]!;
    const mediaSelectionTool = tools.tools.find((tool) => tool.name === "seleccionar_ordenar_medios_instagram");
    assert.ok(mediaSelectionTool);
    assert.deepEqual(((mediaSelectionTool.inputSchema as { required?: string[] }).required ?? []).sort(), [
      "assetIds",
      "publicationId",
    ]);
    const fixturePhotoRights = (status: "pending" | "approved") => ({
      sourceUrl: "https://press.example.test/fixture-image",
      creator: "Prensa de prueba",
      license: "written permission",
      licenseVersion: "1",
      licenseUrl: "https://press.example.test/terms",
      permissionType: "written_permission" as const,
      termsUrl: "https://press.example.test/terms",
      evidenceUrl: "https://press.example.test/permission",
      evidenceCheckedAt: new Date().toISOString(),
      allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"] as (
        "instagram" | "commercial" | "adaptation" | "platform_sublicense"
      )[],
      subjectContext: "Banda de prueba en festival",
      contextType: "artist_or_subject" as const,
      documentaryPhotograph: true,
      review: { status, ...(status === "approved" ? { reviewedBy: "reviewer-fixture" } : {}) },
    });
    const carouselAssets = Array.from({ length: 4 }, (_, index) => ({
      id: `fixture-render-${index + 1}`,
      url: `https://afterstage.test/media/fixture-render-${index + 1}.jpg`,
      mediaType: "image" as const,
      altText: `Lámina renderizada ${index + 1}`,
      credit: `Crédito render ${index + 1}`,
    }));
    const posterAsset = {
      id: "fixture-official-poster",
      url: "https://afterstage.test/media/fixture-official-poster.jpg",
      mediaType: "image" as const,
      altText: "Afiche oficial completo del festival de prueba",
      credit: "Afiche oficial · prensa de prueba",
      photoRights: fixturePhotoRights("pending"),
    };
    const fixtureCarousel = await manager.create({
      type: "carousel",
      title: "Carrusel sintético con afiche adjunto",
      summary: "Fixture de selección y orden de medios.",
      body: "No representa una nota real.",
      status: "draft",
      channels: ["instagram"],
      instagramCopy: "Caption sintético para probar el contrato.",
      visualSource: "photograph",
      socialTemplateId: template.id,
      socialTemplateVersion: template.templateVersion,
      assets: [...carouselAssets, posterAsset],
      socialSlides: carouselAssets.map((asset, index) => ({
        text: `Texto de prueba ${index + 1}`,
        source: {
          ...asset,
          id: `fixture-source-${index + 1}`,
          url: `https://press.example.test/source-${index + 1}.jpg`,
          photoRights: fixturePhotoRights("pending"),
        },
      })),
    });
    await manager.store.update(fixtureCarousel.id, {
      socialSlides: fixtureCarousel.socialSlides!.map((slide, index) =>
        index === 0 ? { ...slide, source: { ...slide.source, photoRights: fixturePhotoRights("approved") } } : slide,
      ),
    });
    const firstPreviewAt = new Date(Date.now() - 60_000).toISOString();
    await manager.update(fixtureCarousel.id, { socialRenderedAt: firstPreviewAt });
    const countBeforeMediaSelection = (await manager.store.list()).length;
    const mediaSelectionArguments = {
      publicationId: fixtureCarousel.id,
      assetIds: [posterAsset.id, carouselAssets[0]!.id, carouselAssets[1]!.id],
    };
    const selectedMedia = await client.callTool({
      name: "seleccionar_ordenar_medios_instagram",
      arguments: mediaSelectionArguments,
    });
    assert.equal(selectedMedia.isError, undefined);
    const selectedMediaResult = selectedMedia.structuredContent as {
      id: string;
      status: string;
      images: Array<{ url: string; altText: string; credit: string }>;
      slides: Array<{ sourceAssetId: string; text: string; altText: string; credit: string }>;
    };
    assert.equal(selectedMediaResult.id, fixtureCarousel.id);
    assert.equal(selectedMediaResult.status, "draft");
    assert.deepEqual(
      selectedMediaResult.images.map(({ url }) => url),
      [posterAsset.url, carouselAssets[0]!.url, carouselAssets[1]!.url],
    );
    assert.equal(selectedMediaResult.images[0]?.credit, posterAsset.credit);
    assert.deepEqual(
      selectedMediaResult.slides.map(({ sourceAssetId }) => sourceAssetId),
      [posterAsset.id, "fixture-source-1", "fixture-source-2"],
    );
    assert.equal(selectedMediaResult.slides[0]?.altText, posterAsset.altText);
    const selectedMediaDocument = await manager.required(fixtureCarousel.id);
    assert.deepEqual(
      selectedMediaDocument.assets.map(({ id }) => id),
      mediaSelectionArguments.assetIds,
    );
    assert.deepEqual(
      selectedMediaDocument.socialSlides?.map(({ source }) => source.id),
      [posterAsset.id, "fixture-source-1", "fixture-source-2"],
    );
    assert.equal(selectedMediaDocument.socialSlides?.[0]?.source.photoRights?.review.status, "pending");
    assert.equal(selectedMediaDocument.socialSlides?.[1]?.source.photoRights?.review.status, "approved");
    assert.equal(selectedMediaDocument.socialSlides?.[1]?.source.photoRights?.review.reviewedBy, "reviewer-fixture");
    assert.deepEqual(
      instagramPhotoRightsReadiness(selectedMediaDocument).assets.map(({ assetId, status }) => ({ assetId, status })),
      [
        { assetId: posterAsset.id, status: "pending" },
        { assetId: "fixture-source-1", status: "approved" },
        { assetId: "fixture-source-2", status: "pending" },
      ],
      "el preflight revisa cada fuente en el orden seleccionado, incluso el afiche agregado",
    );
    assert.ok(Date.parse(selectedMediaDocument.socialRenderedAt!) > Date.parse(firstPreviewAt));
    assert.equal((await manager.store.list()).length, countBeforeMediaSelection, "edita la misma nota sin duplicarla");
    const eventsAfterSelection = selectedMediaDocument.publicationEvents?.length;
    const selectedAgain = await client.callTool({
      name: "seleccionar_ordenar_medios_instagram",
      arguments: mediaSelectionArguments,
    });
    assert.equal(selectedAgain.isError, undefined);
    assert.equal((await manager.required(fixtureCarousel.id)).publicationEvents?.length, eventsAfterSelection);

    const noteBeforeRejectedSelection = await manager.required(fixtureCarousel.id);
    currentAuth = authInfo(["viewer"]);
    const unauthorizedSelection = await client.callTool({
      name: "seleccionar_ordenar_medios_instagram",
      arguments: mediaSelectionArguments,
    });
    currentAuth = authInfo(["editor"]);
    assert.equal(unauthorizedSelection.isError, true, "requiere notes:write y rol editorial");
    const foreignAsset = await manager.create({
      title: "Nota sintética dueña de otro medio",
      body: "Fixture de ownership.",
      channels: ["instagram"],
      assets: [{ id: "fixture-foreign-asset", url: "https://afterstage.test/media/foreign.jpg" }],
    });
    const foreignSelection = await client.callTool({
      name: "seleccionar_ordenar_medios_instagram",
      arguments: { publicationId: fixtureCarousel.id, assetIds: ["fixture-foreign-asset", carouselAssets[1]!.id] },
    });
    assert.equal(foreignSelection.isError, true, `no acepta medios de otra nota ${foreignAsset.id}`);
    const singletonCarouselSelection = await client.callTool({
      name: "seleccionar_ordenar_medios_instagram",
      arguments: { publicationId: fixtureCarousel.id, assetIds: [posterAsset.id] },
    });
    assert.equal(singletonCarouselSelection.isError, true, "mantiene el mínimo de dos láminas de un carrusel");
    assert.deepEqual(await manager.required(fixtureCarousel.id), noteBeforeRejectedSelection);

    await manager.update(fixtureCarousel.id, { status: "review" });
    await manager.update(fixtureCarousel.id, { status: "approved" });
    const scheduleWithUnreviewedPoster = await manager.update(fixtureCarousel.id, {
      status: "scheduled",
      scheduledAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
    });
    assert.equal(scheduleWithUnreviewedPoster.status, "scheduled", "la revisión de derechos ya no bloquea el flujo");
    const shortSchedule = await manager
      .update(fixtureCarousel.id, {
        status: "scheduled",
        scheduledAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      })
      .catch((error: unknown) => error);
    assert.ok(shortSchedule instanceof Error && /una hora/.test(shortSchedule.message));
    assert.equal((await manager.required(fixtureCarousel.id)).status, "scheduled");
    const nonDraftSelection = await client.callTool({
      name: "seleccionar_ordenar_medios_instagram",
      arguments: mediaSelectionArguments,
    });
    assert.equal(nonDraftSelection.isError, true, "rechaza editar una pieza que ya salió de borrador");

    const series = await socialSeries.create({
      slug: "contract-series",
      name: "Serie de prueba",
      description: "Serie de contrato",
      templateSlug: template.slug,
      editorialBrief: "Crear contenido verificable para la prueba",
      active: true,
      autoPublish: false,
      cadence: { every: 1, unit: "week" },
      nextRunAt: "2026-11-13",
    });
    const priorCarouselCount = (await manager.store.list()).length;
    const testImage =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCABQAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDj6KKKs+5CiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//Z";
    const seriesDraftArguments = {
      seriesId: series.id,
      title: "Carrusel de prueba",
      instagramCopy: "Caption verificable",
      slides: [
        {
          image: { base64: testImage, altText: "Primera foto" },
          text: "Lámina uno",
        },
        {
          image: { base64: testImage, altText: "Segunda foto" },
          text: "Lámina dos",
        },
      ],
      source: "Fuente de prueba",
      idempotencyKey: "series-draft-contract-1",
    };
    const seriesDraftFirst = await client.callTool({
      name: "crear_borrador_serie_social",
      arguments: seriesDraftArguments,
    });
    const seriesDraftReplay = await client.callTool({
      name: "crear_borrador_serie_social",
      arguments: seriesDraftArguments,
    });
    assert.equal(seriesDraftFirst.isError, undefined);
    assert.equal(seriesDraftReplay.isError, undefined);
    assert.deepEqual(seriesDraftReplay.structuredContent, seriesDraftFirst.structuredContent);
    assert.equal((await manager.store.list()).length, priorCarouselCount + 1);
    const seriesAfterDraft = await socialSeries.get(series.id);
    assert.equal(seriesAfterDraft?.lastDraftId, (seriesDraftFirst.structuredContent as { id: string }).id);
    const storedOperations = JSON.parse(
      await readFile(path.join(directoryPath, "press-idempotency.json"), "utf8"),
    ) as Array<{
      result?: Record<string, unknown>;
      status: string;
    }>;
    const storedSeriesDraft = storedOperations.find((operation) => operation.result?.seriesNextRunAt);
    assert.deepEqual(Object.keys(storedSeriesDraft?.result ?? {}).sort(), ["id", "seriesNextRunAt"]);
    const keyConflict = await client.callTool({
      name: "crear_borrador_serie_social",
      arguments: { ...seriesDraftArguments, title: "Otro carrusel" },
    });
    assert.equal(keyConflict.isError, true);
    const previousToken = process.env.META_ACCESS_TOKEN;
    const previousAccount = process.env.META_INSTAGRAM_ACCOUNT_ID;
    const previousFetch = globalThis.fetch;
    let sendCount = 0;
    process.env.META_ACCESS_TOKEN = "test-token-not-a-secret";
    process.env.META_INSTAGRAM_ACCOUNT_ID = "test-account";
    globalThis.fetch = async () => {
      sendCount += 1;
      return new Response(JSON.stringify({ message_id: "meta-message-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    currentAuth = authInfo(["admin"]);
    try {
      const sendArguments = {
        recipientId: "recipient-1",
        message: "Gracias por escribirnos.",
        idempotencyKey: "instagram-send-1",
      };
      const sent = await client.callTool({ name: "instagram_responder_mensaje", arguments: sendArguments });
      const replay = await client.callTool({ name: "instagram_responder_mensaje", arguments: sendArguments });
      const conflict = await client.callTool({
        name: "instagram_responder_mensaje",
        arguments: { ...sendArguments, message: "Otro mensaje." },
      });
      assert.equal(sent.isError, undefined);
      assert.equal(replay.isError, undefined);
      assert.equal(conflict.isError, true);
      assert.deepEqual(replay.structuredContent, sent.structuredContent);
      assert.equal(sendCount, 1);
      const replyArguments = {
        commentId: "comment-1",
        message: "Gracias por comentar.",
        idempotencyKey: "instagram-comment-reply-1",
      };
      const replySent = await client.callTool({
        name: "instagram_responder_comentario",
        arguments: replyArguments,
      });
      const replyReplay = await client.callTool({
        name: "instagram_responder_comentario",
        arguments: replyArguments,
      });
      assert.equal(replySent.isError, undefined);
      assert.equal(replyReplay.isError, undefined);
      assert.deepEqual(replyReplay.structuredContent, replySent.structuredContent);
      assert.equal(sendCount, 2);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousToken === undefined) delete process.env.META_ACCESS_TOKEN;
      else process.env.META_ACCESS_TOKEN = previousToken;
      if (previousAccount === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
      else process.env.META_INSTAGRAM_ACCOUNT_ID = previousAccount;
      currentAuth = authInfo(["editor"]);
    }
    const event = (await press.snapshot()).events[0]!;
    const forumArguments = {
      action: "create_forum_thread",
      data: {
        eventId: event.id,
        title: "Consulta de transporte",
        body: "¿Alguien sale desde zona oeste?",
        authorName: "Persona de prueba",
        authorEmail: "persona@example.com",
      },
    };
    const forumFirst = await client.callTool({ name: "gestionar_operacion_plataforma", arguments: forumArguments });
    const forumReplay = await client.callTool({ name: "gestionar_operacion_plataforma", arguments: forumArguments });
    assert.equal(forumFirst.isError, undefined);
    assert.equal(forumReplay.isError, undefined);
    const firstItem = (forumFirst.structuredContent as { item: { id: string } }).item;
    const replayItem = (forumReplay.structuredContent as { item: { id: string } }).item;
    assert.equal(replayItem.id, firstItem.id);
    assert.equal((await platform.snapshot()).forumThreads.length, 1);
    const createEventTool = tools.tools.find((tool) => tool.name === "crear_evento");
    const requiredEventFields = ((createEventTool?.inputSchema as { required?: string[] } | undefined)?.required ?? [])
      .slice()
      .sort();
    assert.deepEqual(requiredEventFields, [
      "artist",
      "city",
      "genres",
      "latitude",
      "longitude",
      "name",
      "startsAt",
      "venue",
    ]);
    const notes = await client.callTool({ name: "listar_notas", arguments: { limit: 1 } });
    assert.equal(notes.isError, undefined);
    const noteResult = notes.structuredContent as { notes: unknown[]; total: number; limit: number };
    assert.equal(Array.isArray(noteResult.notes), true);
    assert.equal(noteResult.total, 5);
    const forbiddenRepost = await client.callTool({
      name: "recompartir_nota_instagram",
      arguments: { id: firstNote.id, idempotencyKey: "mcp-repost-1" },
    });
    assert.equal(forbiddenRepost.isError, true);
    const forbiddenManualPublish = await client.callTool({
      name: "publicar_nota_instagram",
      arguments: { id: firstNote.id, confirmManualPublication: true },
    });
    assert.equal(forbiddenManualPublish.isError, true);
    assert.equal(noteResult.limit, 1);
    assert.equal(noteResult.notes.length, 1);

    const drafts = await client.callTool({ name: "consultar_borradores", arguments: { query: "Primera", limit: 10 } });
    assert.equal(drafts.isError, undefined);
    const draftsResult = drafts.structuredContent as {
      notes: Array<Record<string, unknown>>;
      total: number;
      limit: number;
    };
    assert.equal(draftsResult.total, 1);
    assert.equal(draftsResult.notes[0]?.title, "Primera nota");

    const reviewQueue = await client.callTool({ name: "listar_cola_revision_ia", arguments: { limit: 20 } });
    assert.equal(reviewQueue.isError, undefined);
    assert.deepEqual((reviewQueue.structuredContent as { candidates: unknown[] }).candidates, []);
    const storyQueue = await client.callTool({
      name: "listar_cola_revision_ia",
      arguments: { limit: 20, type: "story" },
    });
    assert.equal(storyQueue.isError, undefined);
    assert.deepEqual((storyQueue.structuredContent as { candidates: unknown[] }).candidates, []);
    currentAuth = authInfo(["press"]);
    const forbiddenAiReview = await client.callTool({
      name: "resolver_revision_ia",
      arguments: {
        id: firstNote.id,
        expectedRevision: "a".repeat(64),
        decision: "accepted",
        reason: "Esta decisión no debe ser aceptada para rol de prensa.",
        idempotencyKey: "review-contract-denied",
      },
    });
    assert.equal(forbiddenAiReview.isError, true);
    currentAuth = authInfo(["editor"]);

    const fullNote = await client.callTool({ name: "obtener_nota", arguments: { id: firstNote.id } });
    assert.equal(fullNote.isError, undefined);
    assert.equal((fullNote.structuredContent as { body: string }).body, "Contenido verificable");
    assert.deepEqual((fullNote.structuredContent as { instagramPhotoRights: unknown }).instagramPhotoRights, {
      applicable: true,
      ready: true,
      assets: [],
    });

    const standardsBefore = await client.callTool({ name: "obtener_estandares_publicaciones", arguments: {} });
    assert.equal(standardsBefore.isError, undefined);
    const initial = standardsBefore.structuredContent as {
      standards: {
        purpose: string;
        accuracy: string[];
        writing: string[];
        images: string[];
        visualPolicy?: { relevance?: string; quality?: string; truth?: string; provenance?: string };
        finalCheck: string[];
      };
      revision: number;
    };
    const standards = {
      ...initial.standards,
      purpose: "Informar con precisión.",
      visualPolicy: {
        relevance: "Fixture: pertinencia con tema y artista.",
        quality: "Fixture: legibilidad móvil.",
        truth: "Fixture: contexto confirmado.",
        provenance: "Fixture: procedencia y atribución verificables.",
      },
    };
    const standardsAfter = await client.callTool({
      name: "actualizar_estandares_publicaciones",
      arguments: { standards, expectedRevision: initial.revision },
    });
    assert.equal(standardsAfter.isError, undefined);
    assert.equal((standardsAfter.structuredContent as { revision: number }).revision, initial.revision + 1);
    const readBack = await client.callTool({ name: "obtener_estandares_publicaciones", arguments: {} });
    assert.deepEqual(
      (readBack.structuredContent as { standards: typeof standards }).standards.visualPolicy,
      standards.visualPolicy,
    );
    const staleUpdate = await client.callTool({
      name: "actualizar_estandares_publicaciones",
      arguments: { standards, expectedRevision: initial.revision },
    });
    assert.equal(staleUpdate.isError, true);
    const catalogAfter = await client.callTool({ name: "listar_plantillas_sociales", arguments: {} });
    assert.equal(
      (catalogAfter.structuredContent as { editorialStandards: { purpose: string } }).editorialStandards.purpose,
      standards.purpose,
    );
    const invalidStandards = await client.callTool({
      name: "actualizar_estandares_publicaciones",
      arguments: { standards: { ...standards, purpose: "" } },
    });
    assert.equal(invalidStandards.isError, true);
    currentAuth = authInfo(["auditor"]);
    const forbiddenStandards = await client.callTool({
      name: "actualizar_estandares_publicaciones",
      arguments: { standards },
    });
    assert.equal(forbiddenStandards.isError, true);
    currentAuth = authInfo(["editor"]);

    const voiceBefore = await client.callTool({ name: "obtener_voz_notero", arguments: {} });
    assert.equal(voiceBefore.isError, undefined);
    assert.equal((voiceBefore.structuredContent as { configured: boolean }).configured, false);

    const voiceAfter = await client.callTool({
      name: "actualizar_voz_notero",
      arguments: {
        guide: "Escribí con tono cercano, preciso y sin exageraciones.",
        examples: ["Usá frases cortas y priorizá datos concretos."],
      },
    });
    assert.equal(voiceAfter.isError, undefined);
    const savedVoice = voiceAfter.structuredContent as {
      configured: boolean;
      guide: string;
      examples: string[];
      revision: number;
    };
    assert.equal(savedVoice.configured, true);
    assert.equal(savedVoice.guide, "Escribí con tono cercano, preciso y sin exageraciones.");
    assert.deepEqual(savedVoice.examples, ["Usá frases cortas y priorizá datos concretos."]);
    assert.equal(savedVoice.revision, 1);

    const directoryWithoutContacts = await client.callTool({
      name: "buscar_directorio",
      arguments: { query: "Banda de prueba", includeContacts: false },
    });
    const safeDirectory = (directoryWithoutContacts.structuredContent as { items: Array<Record<string, unknown>> })
      .items[0]!;
    assert.deepEqual(safeDirectory.contacts, []);
    assert.equal("emails" in safeDirectory, false);
    assert.equal("phones" in safeDirectory, false);

    const directoryWithContacts = await client.callTool({
      name: "buscar_directorio",
      arguments: { query: "Banda de prueba", includeContacts: true },
    });
    const detailedDirectory = (directoryWithContacts.structuredContent as { items: Array<Record<string, unknown>> })
      .items[0]!;
    assert.deepEqual(detailedDirectory.emails, ["banda@example.com"]);
    assert.equal((detailedDirectory.contacts as Array<Record<string, unknown>>)[0]?.email, "manager@example.com");

    const createdDirectoryItem = await client.callTool({
      name: "crear_contacto",
      arguments: {
        idempotencyKey: "directory-contact-contract-1",
        kind: "media",
        name: "Medio creado por MCP",
        city: "CABA",
        emails: ["medio@example.com"],
        contacts: [{ name: "Editora MCP", email: "editora@example.com" }],
      },
    });
    assert.equal(createdDirectoryItem.isError, undefined);
    const createdDirectoryResult = createdDirectoryItem.structuredContent as { id: string; createdBy: string };
    assert.equal(createdDirectoryResult.createdBy, "editor-1");
    const updatedDirectoryItem = await client.callTool({
      name: "actualizar_contacto",
      arguments: { id: createdDirectoryResult.id, description: "Medio actualizado desde MCP" },
    });
    assert.equal(updatedDirectoryItem.isError, undefined);
    assert.equal(
      (updatedDirectoryItem.structuredContent as { description: string }).description,
      "Medio actualizado desde MCP",
    );

    const draft = await client.callTool({
      name: "crear_nota",
      arguments: {
        title: "La banda de prueba presenta una canción nueva",
        summary: "Una novedad de la escena local.",
        body: "La banda de prueba presentó una canción nueva en CABA.",
        idempotencyKey: "contract-note-1",
      },
    });
    assert.equal(draft.isError, undefined);
    const draftResult = draft.structuredContent as { id: string; status: string; idempotencyKey?: string };
    assert.equal(draftResult.status, "draft");
    assert.equal("idempotencyKey" in draftResult, false);
    const imageNote = await client.callTool({
      name: "crear_nota",
      arguments: {
        title: "Nota MCP con imagen adjunta",
        body: "Contenido de prueba con imagen.",
        images: [
          {
            base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            mimeType: "image/png",
          },
        ],
      },
    });
    assert.equal(imageNote.isError, undefined);
    const imageNoteResult = imageNote.structuredContent as {
      id: string;
      assets: Array<{ url: string; localPath: string }>;
    };
    assert.equal(imageNoteResult.assets.length, 1);
    assert.match(imageNoteResult.assets[0]!.url, /^https:\/\/afterstage\.test\/media\//);
    const addedImage = await client.callTool({
      name: "agregar_imagenes_nota",
      arguments: {
        id: imageNoteResult.id,
        images: [
          {
            base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            mimeType: "image/png",
          },
        ],
      },
    });
    assert.equal(addedImage.isError, undefined);
    assert.equal((addedImage.structuredContent as { assets: unknown[] }).assets.length, 2);
    const modified = await client.callTool({
      name: "modificar_nota",
      arguments: {
        id: draftResult.id,
        title: "La banda de prueba presenta una canción nueva — actualización",
        summary: "La novedad de la escena local, actualizada.",
      },
    });
    assert.equal(modified.isError, undefined);
    const modifiedResult = modified.structuredContent as {
      id: string;
      status: string;
      title: string;
      updatedBy: string;
    };
    assert.equal(modifiedResult.id, draftResult.id);
    assert.equal(modifiedResult.status, "draft");
    assert.equal(modifiedResult.title, "La banda de prueba presenta una canción nueva — actualización");
    assert.equal(modifiedResult.updatedBy, "editor-1");
    const canonicalUpdate = await client.callTool({
      name: "actualizar_nota",
      arguments: { id: draftResult.id, body: "Contenido corregido por el editor." },
    });
    assert.equal(canonicalUpdate.isError, undefined);
    assert.equal((canonicalUpdate.structuredContent as { body: string }).body, "Contenido corregido por el editor.");
    const replay = await client.callTool({
      name: "crear_nota",
      arguments: {
        title: "La banda de prueba presenta una canción nueva",
        summary: "Una novedad de la escena local.",
        body: "La banda de prueba presentó una canción nueva en CABA.",
        idempotencyKey: "contract-note-1",
      },
    });
    assert.equal((replay.structuredContent as { id: string }).id, draftResult.id);

    currentAuth = authInfo(["press"]);
    const agenda = await client.callTool({
      name: "listar_agenda",
      arguments: {
        query: "festival",
        from: "2099-10-01T00:00:00.000Z",
        to: "2099-12-02T00:00:00.001Z",
        limit: 100,
        status: "planned",
      },
    });
    assert.equal(agenda.isError, undefined);
    const agendaResult = agenda.structuredContent as { events: unknown[]; total: number };
    assert.equal(agendaResult.total, 1);
    assert.equal(agendaResult.events.length, 1);

    const createdEvent = await client.callTool({
      name: "crear_evento",
      arguments: {
        idempotencyKey: "event-contract-1",
        name: "Fecha creada por MCP",
        artist: "Artista de prueba",
        venue: "Sala MCP",
        city: "CABA",
        latitude: -34.6037,
        longitude: -58.3816,
        genres: ["Rock"],
        startsAt: "2026-12-05T20:00:00.000Z",
      },
    });
    assert.equal(createdEvent.isError, undefined);
    const createdEventResult = createdEvent.structuredContent as { id: string; createdBy: string };
    assert.equal(createdEventResult.createdBy, "editor-1");

    const incompleteEvent = await client.callTool({
      name: "crear_evento",
      arguments: { name: "Evento incompleto", genres: ["Rock"] },
    });
    assert.equal(incompleteEvent.isError, true);

    const contact = await press.createContact({ name: "Producción MCP", email: "produccion@example.com" });
    const accreditation = await client.callTool({
      name: "gestionar_acreditacion",
      arguments: {
        action: "crear",
        idempotencyKey: "accreditation-contract-1",
        eventId: createdEventResult.id,
        contactId: contact.id,
        subject: "Acreditación MCP",
      },
    });
    assert.equal(accreditation.isError, undefined);
    const accreditationResult = accreditation.structuredContent as { id: string; managedBy: string };
    assert.equal(accreditationResult.managedBy, "editor-1");

    const updatedAccreditation = await client.callTool({
      name: "gestionar_acreditacion",
      arguments: { action: "actualizar", id: accreditationResult.id, status: "sent" },
    });
    assert.equal(updatedAccreditation.isError, undefined);

    const stats = await client.callTool({ name: "obtener_estadisticas", arguments: {} });
    assert.equal(stats.isError, undefined);
    const statistics = stats.structuredContent as {
      publications: { total: number };
      agenda: { events: number; accreditations: number };
    };
    assert.equal(statistics.publications.total, 0);
    assert.equal(statistics.agenda.events, 2);
    assert.equal(statistics.agenda.accreditations, 1);

    const replacements = await client.callTool({
      name: "listar_reemplazos",
      arguments: { profile: "photographer", includeApplications: true },
    });
    assert.equal(replacements.isError, undefined);
    const replacementResult = replacements.structuredContent as {
      searches: unknown[];
      applications: unknown[];
      total: number;
    };
    assert.equal(replacementResult.total, 1);
    assert.equal(replacementResult.searches.length, 1);
    assert.equal(replacementResult.applications.length, 1);

    const invalidDateRange = await client.callTool({
      name: "listar_agenda",
      arguments: { from: "2026-12-01T00:00:00.000Z", to: "2026-10-01T00:00:00.000Z" },
    });
    assert.equal(invalidDateRange.isError, true);

    const civilDateEvent = await press.createEvent({
      name: "Fecha civil MCP",
      genres: ["Rock"],
      dates: ["2099-12-12T00:00:00.000Z"],
      datePrecision: "civil",
    });
    const civilDateMatch = await client.callTool({
      name: "listar_agenda",
      arguments: {
        from: "2099-12-12T00:00:00.000Z",
        to: "2099-12-12T23:59:59.999Z",
        query: "Fecha civil MCP",
      },
    });
    assert.equal(
      (civilDateMatch.structuredContent as { events: Array<{ id: string }> }).events.some(
        ({ id }) => id === civilDateEvent.id,
      ),
      true,
    );
    const archivedCoveredEvent = await press.createEvent({
      name: "Cobertura histórica",
      genres: ["Rock"],
      startsAt: "2025-12-12T00:30:00.000Z",
      datePrecision: "instant",
    });
    await press.updateEvent(archivedCoveredEvent.id, { status: "covered" });
    const historicalRange = await client.callTool({
      name: "listar_agenda",
      arguments: {
        status: "covered",
        from: "2025-12-12T00:00:00.000Z",
        to: "2025-12-13T00:00:00.000Z",
        query: "Cobertura histórica",
      },
    });
    assert.equal(
      (historicalRange.structuredContent as { events: Array<{ id: string }> }).events.some(
        ({ id }) => id === archivedCoveredEvent.id,
      ),
      true,
    );

    currentAuth = authInfo(["editor"]);
    const forbiddenGrowth = await client.callTool({ name: "analizar_crecimiento_instagram", arguments: {} });
    assert.equal(forbiddenGrowth.isError, true);
    currentAuth = {
      ...authInfo(["editor"]),
      extra: { userId: "editor-1", roles: ["editor"], permissions: ["instagram:metrics"] },
    };
    const growth = await client.callTool({
      name: "analizar_crecimiento_instagram",
      arguments: { days: 7, placement: "story", dayType: "extra" },
    });
    assert.equal(growth.isError, undefined);
    assert.equal((growth.structuredContent as { days: number }).days, 7);
    assert.equal(
      (growth.structuredContent as { editorialReview: { coveragePercent: number | null } }).editorialReview
        .coveragePercent,
      null,
    );
    currentAuth = authInfo(["editor"]);
    const stateChange = await client.callTool({
      name: "cambiar_estado_nota",
      arguments: { id: firstNote.id, status: "review" },
    });
    assert.equal(stateChange.isError, undefined);
    assert.equal((stateChange.structuredContent as { status: string }).status, "review");
    const forbiddenAgenda = await client.callTool({ name: "listar_agenda", arguments: {} });
    assert.equal(forbiddenAgenda.isError, true);
    const forbiddenReplacements = await client.callTool({ name: "listar_reemplazos", arguments: {} });
    assert.equal(forbiddenReplacements.isError, true);

    currentAuth = authInfo(["auditor"]);
    const forbiddenContacts = await client.callTool({
      name: "buscar_directorio",
      arguments: { includeContacts: true },
    });
    assert.equal(forbiddenContacts.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP recupera idempotentemente solo la falla conocida y vuelve a draft sin publicar ni ampliar rol", async (context) => {
  const previousJwtSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "mcp-story-recovery-fixture-secret";
  context.after(() => {
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  });
  const directoryPath = await mkdtemp(path.join(os.tmpdir(), "afterstage-mcp-story-recovery-"));
  context.after(() => rm(directoryPath, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directoryPath));
  const press = new PressManager(new PressStore(directoryPath));
  const story = await manager.create({
    title: "Story recuperación MCP fixture",
    type: "story",
    channels: ["instagram"],
    instagramCopy: "Anuncio de fixture comprobable.",
    socialTemplateId: "historia-en-vivo:v1",
    socialRenderedAt: "2026-12-31T13:43:27.350Z",
    idempotencyKey: "daily-news-story:2026-12-31",
    assets: [
      {
        id: "rendered-story-mcp-fixture",
        url: "https://afterstage.test/media/story.png",
        localPath: "story.png",
        mediaType: "image",
        altText: "Imagen de fixture.",
        credit: "Fixture",
      },
    ],
  });
  await manager.store.update(story.id, {
    status: "failed",
    attempts: 5,
    lastError: "Instagram requiere al menos una imagen con URL pública",
    scheduledAt: null,
    nextAttemptAt: null,
  });
  const expectedRevision = publicationRevisionFor(story)!;
  const server = createRemoteMcpServer(manager, press, new DirectoryManager(), ["editor"]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let currentAuth = authInfo(["editor"]);
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: currentAuth });
  await server.connect(serverTransport);
  const client = new Client({ name: "story-recovery-contract-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes("recuperar_fallo_publicacion"));
    const args = {
      id: story.id,
      expectedRevision,
      reason: "Fix de publicación desplegado; el medio remoto no se llegó a crear.",
      idempotencyKey: "story-recovery-fixture-1",
    };
    const recovered = await client.callTool({ name: "recuperar_fallo_publicacion", arguments: args });
    const replay = await client.callTool({ name: "recuperar_fallo_publicacion", arguments: args });
    assert.equal(recovered.isError, undefined);
    assert.deepEqual(replay.structuredContent, recovered.structuredContent);
    assert.deepEqual(recovered.structuredContent, {
      id: story.id,
      status: "draft",
      attempts: 0,
      lastError: null,
      recoveredAt: (recovered.structuredContent as { recoveredAt: string }).recoveredAt,
      reason: args.reason,
      recoveryCode: "legacy_rendered_story_media_filter",
    });
    assert.equal((await manager.required(story.id)).status, "draft");
    assert.equal((await manager.required(story.id)).attempts, 0);

    currentAuth = authInfo(["press"]);
    const revokedRole = await client.callTool({ name: "recuperar_fallo_publicacion", arguments: args });
    assert.equal(revokedRole.isError, true);
    assert.equal((await manager.required(story.id)).status, "draft");
  } finally {
    await client.close();
    await server.close();
  }
});

test("filtra las tools expuestas según los roles del usuario", async () => {
  const server = createRemoteMcpServer(new ContentManager(), new PressManager(), new DirectoryManager(), ["editor"]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "role-filter-test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((tool) => tool.name).sort(),
      [
        "incorporar_borrador_revision_ia",
        "preparar_borrador_instagram_revision_ia",
        "revisar_derechos_foto_ia_instagram",
        "analizar_novedades_gemini",
        "crear_copy_gemini",
        "crear_paquete_novedad_gemini",
        "generar_borrador_novedad",
        "buscar_novedades_semana",
        "estado_automatizacion_novedades",
        "eliminar_fuente_novedades",
        "guardar_fuente_novedades",
        "listar_fuentes_novedades",
        "listar_novedades_scrapeadas",
        "scrapear_novedades",
        "seleccionar_ordenar_medios_instagram",
        "actualizar_blacklist_correo",
        "actualizar_contacto",
        "actualizar_nota",
        "actualizar_ruta_correo",
        "agregar_imagenes_nota",
        "buscar_directorio",
        "buscar_fotos_instagram",
        "cambiar_estado_nota",
        "recuperar_fallo_publicacion",
        "consultar_borradores",
        "listar_cola_revision_ia",
        "corregir_lamina_instagram",
        "crear_carrusel_instagram",
        "crear_grafica_tipografica_instagram",
        "crear_pieza_instagram",
        "crear_reporte_bug",
        "listar_reportes_bug",
        "crear_serie_social",
        "actualizar_serie_social",
        "listar_series_sociales",
        "crear_borrador_serie_social",
        "crear_contacto",
        "crear_nota",
        "recompartir_nota_instagram",
        "resolver_revision_ia",
        "crear_ruta_correo",
        "eliminar_ruta_correo",
        "get_profile",
        "obtener_catalogo_editorial",
        "configurar_fuente_editorial",
        "actualizar_radar_editorial",
        "listar_radar_editorial",
        "rankear_pool_editorial",
        "guardar_candidato_evergreen",
        "listar_notas",
        "listar_plantillas_sociales",
        "obtener_estandares_publicaciones",
        "actualizar_estandares_publicaciones",
        "listar_rutas_correo",
        "listar_conversaciones_correo",
        "leer_conversacion_correo",
        "responder_conversacion_correo",
        "obtener_estado_plataforma",
        "gestionar_operacion_plataforma",
        "listar_blacklist_correo",
        "modificar_nota",
        "obtener_nota",
        "obtener_versiones_deployadas",
        "obtener_voz_notero",
        "programar_extra_editorial_instagram",
        "actualizar_voz_notero",
        "revisar_derechos_foto_instagram",
        "seleccion_semanal_agenda",
      ].sort(),
    );
    const forbidden = await client.callTool({ name: "crear_evento", arguments: { name: "No debe existir" } });
    assert.equal(forbidden.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("get_profile diagnostica scopes, política de grant y tools efectivas de la sesión", async () => {
  const server = createRemoteMcpServer(new ContentManager(), new PressManager(), new DirectoryManager(), ["admin"]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let currentAuth: { token: string; clientId: string; scopes: string[]; extra: Record<string, unknown> } = authInfo([
    "admin",
  ]);
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: currentAuth });
  await server.connect(serverTransport);
  const client = new Client({ name: "profile-tool-diagnostics-contract", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    const derived = await client.callTool({ name: "get_profile", arguments: {} });
    assert.equal(derived.isError, undefined, JSON.stringify(derived));
    const derivedProfile = derived.structuredContent as {
      consentedScopes: string[];
      toolGrantPolicy: string;
      toolGrantPolicySource: string;
      explicitlyGrantedTools: string[];
      effectiveToolNames: string[];
    };
    assert.equal(derivedProfile.toolGrantPolicy, "scope_derived");
    assert.equal(derivedProfile.toolGrantPolicySource, "legacy_scope_derived");
    assert.ok(derivedProfile.consentedScopes.includes("notes:write"));
    assert.ok(derivedProfile.effectiveToolNames.includes("recuperar_fallo_publicacion"));

    currentAuth = {
      ...authInfo(["admin"]),
      extra: {
        userId: "editor-1",
        roles: ["admin"],
        permissions: [],
        toolGrantPolicy: "scope_derived",
        toolGrantPolicySource: "legacy_full_catalog_snapshot",
        grantedTools: ["get_profile", "listar_notas", "recuperar_fallo_publicacion"],
      },
    };
    const migrated = await client.callTool({ name: "get_profile", arguments: {} });
    assert.equal(migrated.isError, undefined, JSON.stringify(migrated));
    assert.equal(
      (migrated.structuredContent as { toolGrantPolicySource: string }).toolGrantPolicySource,
      "legacy_full_catalog_snapshot",
    );

    currentAuth = {
      ...authInfo(["admin"]),
      scopes: ["notes:read"],
      extra: {
        userId: "editor-1",
        roles: ["admin"],
        permissions: [],
        toolGrantPolicy: "explicit",
        grantedTools: ["get_profile", "listar_notas", "recuperar_fallo_publicacion"],
      },
    };
    const limited = await client.callTool({ name: "get_profile", arguments: {} });
    assert.equal(limited.isError, undefined, JSON.stringify(limited));
    const limitedProfile = limited.structuredContent as {
      toolGrantPolicy: string;
      explicitlyGrantedTools: string[];
      effectiveToolNames: string[];
    };
    assert.equal(limitedProfile.toolGrantPolicy, "explicit");
    assert.deepEqual(limitedProfile.explicitlyGrantedTools, [
      "get_profile",
      "listar_notas",
      "recuperar_fallo_publicacion",
    ]);
    assert.deepEqual(limitedProfile.effectiveToolNames, ["get_profile", "listar_notas"]);

    // This models a previously broad grant after the identity's editor/admin role was revoked.
    currentAuth = {
      ...currentAuth,
      scopes: ["notes:read", "notes:write"],
      extra: {
        userId: "editor-1",
        roles: ["auditor"],
        permissions: [],
        toolGrantPolicy: "scope_derived",
        grantedTools: ["get_profile", "listar_notas", "crear_nota", "recuperar_fallo_publicacion"],
      },
    };
    const revokedRole = await client.callTool({ name: "get_profile", arguments: {} });
    assert.equal(revokedRole.isError, undefined, JSON.stringify(revokedRole));
    const revokedProfile = revokedRole.structuredContent as { effectiveToolNames: string[] };
    assert.ok(revokedProfile.effectiveToolNames.includes("listar_notas"));
    assert.ok(!revokedProfile.effectiveToolNames.includes("crear_nota"));
    assert.ok(!revokedProfile.effectiveToolNames.includes("recuperar_fallo_publicacion"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("informa el build de cada componente desde el artefacto sin inferirlo desde Git", async (context) => {
  const sha = "a".repeat(40);
  context.mock.method(globalThis, "fetch", async (input: string | URL, options: RequestInit) => {
    assert.equal(String(input), "https://afterstage.ar/version.json");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    return Response.json({ version: "2.1.0", commit: sha, buildRun: "420.1" });
  });
  const values = { AFTERSTAGE_RELEASE_VERSION: "3.1.0", AFTERSTAGE_RELEASE_SHA: sha, AFTERSTAGE_BUILD_RUN: "421.1" };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = createRemoteMcpServer(new ContentManager(), new PressManager(), new DirectoryManager(), ["editor"]);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: authInfo(["editor"]) });
  await server.connect(serverTransport);
  const client = new Client({ name: "version-contract-test", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name: "obtener_versiones_deployadas", arguments: {} });
    assert.equal(result.isError, undefined);
    const data = result.structuredContent as {
      backend: { status: string; version: string; commit: string };
      frontend: { status: string; version: string; commit: string };
      ci: { status: string; backendBuildRun: string; frontendBuildRun: string };
      configuration: { status: string };
    };
    assert.equal(data.backend.status, "observed");
    assert.equal(data.backend.version, "3.1.0");
    assert.equal(data.frontend.status, "observed");
    assert.equal(data.frontend.commit, sha);
    assert.equal(data.ci.backendBuildRun, "421.1");
    assert.equal(data.ci.frontendBuildRun, "420.1");
    assert.equal(data.configuration.status, "unknown");
  } finally {
    await client.close();
    await server.close();
  }
});

test("genera desde una selección del radar un borrador de Instagram con fuente interna y sin duplicar", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-radar-drafts-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  context.after(() => {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  });
  const item: ScrapedItem = {
    id: "a9db0111-42f4-4389-abc5-de8060808e06",
    title: "Nora Polar presenta su álbum en Rosario",
    sourceName: "Prensa de la artista",
    sourceId: "press",
    topic: "lanzamientos",
    url: "https://example.com/comunicados/nora-polar",
    summary: "La presentación en vivo será el sábado 12 de diciembre a las 21 en el centro cultural Los Puentes.",
    scrapedAt: "2026-12-09T10:00:00Z",
  };
  const aiNews = new AiNewsManager({
    listSources: async () => [],
    saveSource: async () => {},
    removeSource: async () => false,
    listItems: async () => [item],
    findItemsByIds: async (ids) => (ids.includes(item.id) ? [item] : []),
    saveItems: async () => {},
  });
  let geminiCalls = 0;
  context.mock.method(globalThis, "fetch", async (url: string | URL) => {
    assert.equal(new URL(String(url)).hostname, "generativelanguage.googleapis.com");
    geminiCalls++;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    articleTitle: item.title,
                    articleSummary: "El debut se presenta en vivo este sábado.",
                    articleBody: item.summary,
                    instagramPost:
                      "Nora Polar presenta su disco en Rosario.\n\nEste sábado a las 21, en Los Puentes.\nFuente: comunicado",
                    stories: [],
                    carouselSlides: [
                      { title: "El concierto", body: "La presentación será este sábado en Rosario." },
                      { title: "El horario", body: "La cita está prevista para las 21." },
                    ],
                    hashtags: ["#NoraPolar", "Rosario", "EnVivo"],
                    imageRecommendation: {
                      kind: "no_image",
                      rationale: "Sin imagen",
                      searchQuery: "",
                      altText: "",
                      sourceUrl: null,
                    },
                  }),
                },
              ],
            },
          },
        ],
      }),
    );
  });
  const manager = new ContentManager(new ContentStore(directory));
  const server = createRemoteMcpServer(
    manager,
    undefined,
    undefined,
    ["editor"],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    aiNews,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  let auth = authInfo(["editor"]);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo: auth });
  await server.connect(serverTransport);
  const client = new Client({ name: "radar-draft-contract", version: "1.0.0" });
  await client.connect(clientTransport);
  try {
    const input = { name: "generar_borrador_novedad", arguments: { query: "música Argentina", itemIds: [item.id] } };
    const missing = await client.callTool({
      ...input,
      arguments: { ...input.arguments, itemIds: ["39df7e01-3903-4267-9bcc-81a35daf98a5"] },
    });
    assert.equal(missing.isError, true);
    const created = await client.callTool(input);
    assert.equal(created.isError ?? false, false);
    const draft = created.structuredContent as Record<string, unknown>;
    assert.equal(draft?.status, "draft");
    assert.equal(draft?.imageStatus, "real-photo-pending");
    assert.match(String(draft?.source), /comunicados\/nora-polar/);
    assert.doesNotMatch(String(draft?.instagramCopy), /Fuente:/);
    const retry = await client.callTool(input);
    const replay = retry.structuredContent as Record<string, unknown>;
    assert.equal(replay.id, draft.id);
    assert.equal(replay.reused, true);
    assert.equal(geminiCalls, 1);
    assert.equal((await manager.store.list()).length, 1);
    auth = authInfo(["viewer"]);
    const denied = await client.callTool(input);
    assert.equal(denied.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});
