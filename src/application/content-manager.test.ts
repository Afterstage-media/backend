import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import sharp from "sharp";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  ContentManager,
  EditorialReviewError,
  hasVerifiedDailyOriginalVisual,
  instagramPhotoRightsReadiness,
} from "./content-manager.js";
import { AiWriter } from "../infrastructure/integrations/ai.js";
import { InstagramMediaValidationError, MetaPublisher } from "../infrastructure/integrations/meta.js";
import { ContentStore } from "../infrastructure/persistence/content-store.js";
import { MediaAssetStore } from "../infrastructure/persistence/media-assets.js";
import { MemorySocialTemplateStore } from "../infrastructure/persistence/social-templates.js";
import { publicationRevisionFor } from "../domain/content/publication-events.js";
import type { SocialTemplate } from "../domain/content/social-template.js";

test("la simulación no altera el estado editorial", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => ({ instagram: "dry-run" }),
    } as unknown as MetaPublisher,
  );
  const created = await manager.create({
    title: "Prueba de publicación",
    channels: ["website"],
    editorialMetadata: {
      candidateId: "radar-fixture-1",
      pillar: "descubrimientos",
      topic: "Una banda regional",
      city: "Rosario",
    },
  });
  assert.equal((await manager.required(created.id)).editorialMetadata?.candidateId, "radar-fixture-1");
  await manager.update(created.id, { status: "review" });
  await manager.update(created.id, { status: "approved" });

  const simulated = await manager.publish(created.id, true);
  assert.equal(simulated.status, "approved");
  assert.equal((await manager.required(created.id)).publishedAt, null);
});

test("retira una sola publicación remota, conserva métricas e historial y no repite la acción", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-removal-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let deleteCalls = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      deleteInstagramMedia: async (mediaId: string) => {
        deleteCalls += 1;
        return { status: "deleted", mediaId };
      },
    } as any,
  );
  const item = await manager.create({ title: "Nota publicada", channels: ["instagram"], type: "carousel" });
  await manager.store.update(item.id, {
    status: "published",
    publishedAt: "2026-12-27T14:00:00.000Z",
    remoteIds: { instagram: "parent-media" },
    publishedMediaId: "parent-media",
    instagramMetrics: {
      likes: 10,
      comments: 1,
      saves: 2,
      shares: 0,
      reach: 30,
      impressions: 0,
      plays: 0,
      totalInteractions: 11,
      fetchedAt: "2026-12-27T14:10:00.000Z",
    },
  });
  const claims = await Promise.all([
    manager.store.claimInstagramRemoval(item.id, "attempt-a", new Date(Date.now() - 600_000).toISOString()),
    manager.store.claimInstagramRemoval(item.id, "attempt-b", new Date(Date.now() - 600_000).toISOString()),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  await manager.store.releaseInstagramRemoval(item.id, claims[0] ? "attempt-a" : "attempt-b");
  const first = await manager.removeInstagramPublication(item.id, "actor-1", "Retirada solicitada por el editor");
  const second = await manager.removeInstagramPublication(item.id, "actor-1", "Reintento idempotente");
  assert.equal(first.status, "removed");
  assert.equal(second.status, "already_removed");
  assert.equal(deleteCalls, 1);
  assert.equal(first.note.remoteIds.instagram, "parent-media");
  assert.equal(first.note.instagramMetrics?.likes, 10);
  assert.equal(first.note.instagramRemoval?.remoteOutcome, "deleted");
});

test("una retirada declarada preserva historial, bloquea republicación y solo se confirma con ausencia remota", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-owner-removal-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let deleteCalls = 0;
  let verification: any = { status: "unsupported_connection", reason: "Falta consentimiento" };
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      deleteInstagramMedia: async () => {
        deleteCalls += 1;
        return { status: "deleted", mediaId: "parent-media" };
      },
      verifyInstagramRemoval: async () => verification,
    } as any,
  );
  const item = await manager.create({ title: "Carrusel ya retirado", channels: ["instagram"], type: "carousel" });
  await manager.store.update(item.id, {
    status: "published",
    publishedAt: "2026-12-27T14:00:00.000Z",
    remoteIds: { instagram: "parent-media" },
    instagramMetrics: {
      likes: 7,
      comments: 0,
      saves: 1,
      shares: 0,
      reach: 8,
      impressions: 0,
      plays: 0,
      totalInteractions: 7,
      fetchedAt: "2026-12-27T14:10:00.000Z",
    },
  });
  const reported = await manager.recordOwnerReportedInstagramRemoval(
    item.id,
    "owner-1",
    "Fede informó retirada manual",
  );
  assert.equal(reported.instagramRemoval?.status, "owner_reported");
  assert.equal(reported.remoteIds.instagram, "parent-media");
  assert.equal(reported.instagramMetrics?.likes, 7);
  await assert.rejects(
    () => manager.removeInstagramPublication(item.id, "owner-1", "no repetir"),
    /declarada por el titular/,
  );
  await assert.rejects(() => manager.repostInstagram(item.id), /retirada/);
  assert.equal(deleteCalls, 0);
  assert.equal((await manager.verifyOwnerReportedInstagramRemoval(item.id)).status, "unverified");
  verification = { status: "confirmed_absent", mediaId: "parent-media" };
  const reconciled = await manager.verifyOwnerReportedInstagramRemoval(item.id);
  assert.equal(reconciled.status, "verified_absent");
  assert.equal(reconciled.note.instagramRemoval?.status, "removed");
  assert.equal(reconciled.note.instagramRemoval?.remoteOutcome, "already_absent");
  assert.equal(deleteCalls, 0);
});

test("permite programar/publicar fotos sin bloquear por revisión de derechos", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-photo-rights-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => ({ instagram: "published-photo" }),
    } as unknown as MetaPublisher,
  );
  const photoRights = {
    sourceUrl: "https://commons.example/recital",
    creator: "Foto Real",
    license: "by",
    licenseVersion: "4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    termsUrl: "https://commons.example/terms",
    permissionType: "license_terms" as const,
    evidenceUrl: "https://commons.example/license-proof",
    evidenceCheckedAt: new Date().toISOString(),
    allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"] as const,
    subjectContext: "Banda Aurora show en Niceto",
    contextType: "artist_or_subject" as const,
    documentaryPhotograph: true as const,
  };
  const item = await manager.create({
    title: "Banda Aurora en Niceto",
    summary: "La banda presentó su nuevo disco en vivo.",
    body: "La cobertura de Banda Aurora en Niceto.",
    instagramCopy: "Banda Aurora en Niceto.",
    channels: ["instagram"],
    visualSource: "brand_graphic",
    assets: [{ id: "photo-1", url: "https://afterstage.test/photo.jpg", credit: "Foto: Foto Real", photoRights }],
  });
  assert.equal(item.visualSource, "photograph");
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await assert.rejects(
    () =>
      manager.update(item.id, {
        visualSource: "brand_graphic",
        status: "scheduled",
        scheduledAt: "2030-01-01T10:00:00.000Z",
      }),
    /El origen visual solo puede definirlo/,
  );
  assert.equal((await manager.required(item.id)).status, "approved");
  await assert.rejects(
    () =>
      manager.reviewInstagramPhoto(
        item.id,
        1,
        "editor-1",
        "approved",
        "Foto de Banda Aurora en Niceto, imagen auténtica y contexto confirmado.",
        true,
        true,
      ),
    /comprobar los términos de la licencia/,
  );
  await assert.rejects(
    () =>
      manager.reviewInstagramPhoto(
        item.id,
        1,
        "editor-1",
        "approved",
        "La foto es de una artista distinta.",
        true,
        true,
        true,
      ),
    /no corresponde/,
  );
  const reviewed = await manager.reviewInstagramPhoto(
    item.id,
    1,
    "editor-1",
    "approved",
    "La foto muestra a Banda Aurora durante su presentación en Niceto.",
    true,
    true,
    true,
  );
  assert.equal(reviewed.assets[0]?.photoRights?.review.status, "approved");
  assert.equal(reviewed.assets[0]?.photoRights?.review.reviewedBy, "editor-1");
  assert.equal(reviewed.assets[0]?.photoRights?.evidenceUrl, "https://commons.example/license-proof");
  const approvedAsset = reviewed.assets[0]!;
  const rights = approvedAsset.photoRights!;
  const carousel = {
    ...reviewed,
    socialSlides: [
      { text: "Aprobada", source: approvedAsset },
      {
        text: "Pendiente",
        source: { ...approvedAsset, id: "pending", photoRights: { ...rights, review: { status: "pending" as const } } },
      },
      {
        text: "Rechazada",
        source: {
          ...approvedAsset,
          id: "rejected",
          photoRights: { ...rights, review: { status: "rejected" as const } },
        },
      },
      { text: "Sin datos", source: { ...approvedAsset, id: "missing", photoRights: undefined } },
    ],
  };
  const readiness = instagramPhotoRightsReadiness(carousel);
  assert.equal(readiness.ready, false);
  assert.deepEqual(
    readiness.assets.map(({ slide, status }) => [slide, status]),
    [
      [1, "approved"],
      [2, "pending"],
      [3, "rejected"],
      [4, "missing"],
    ],
  );
  await manager.update(item.id, { status: "scheduled", scheduledAt: "2030-01-01T10:00:00.000Z" });
  const published = await manager.publish(item.id);
  assert.equal(published.status, "published");
});

test("la ruta programada respeta una hora, deduplica por día ART y no reintenta una reserva incierta", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-editorial-auto-schedule-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const fixedNow = Date.parse("2026-12-18T12:00:00.000Z"); // 09:00 en Buenos Aires
  context.mock.timers.enable({ apis: ["Date"], now: fixedNow });
  let calls = 0;
  let failureMode = false;
  const publisher = {
    publish: async (_item: any, _dryRun: boolean, onContainer: any, onAttempt: any, onPublished: any) => {
      calls += 1;
      await onContainer(`fixture-container-${calls}`);
      await onAttempt();
      if (failureMode) throw new Error("timeout after simulated remote acceptance");
      await onPublished(`fixture-media-${calls}`);
      return { instagram: `fixture-media-${calls}`, containerId: `fixture-container-${calls}` };
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const artDay = () =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Argentina/Buenos_Aires",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  const makeScheduledCandidate = async (title: string) => {
    const day = artDay();
    const input = {
      title,
      summary: `${title} comparte una novedad confirmada por el sello y una fuente editorial verificable.`,
      instagramCopy: `${title}. Información confirmada por la fuente oficial.`,
      channels: ["instagram" as const],
      idempotencyKey: `editorial-news:${day}`,
      assets: [
        {
          id: `photo-${day}`,
          url: `https://media.example.test/${day}.jpg`,
          credit: "Foto: fuente editorial de prueba",
          photoRights: {
            sourceUrl: `https://press.example.test/${day}`,
            creator: "Fotógrafa de prueba",
            license: "by",
            licenseVersion: "4.0",
            licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
            termsUrl: "https://press.example.test/terms",
            permissionType: "license_terms" as const,
            evidenceUrl: `https://press.example.test/evidence/${day}`,
            evidenceCheckedAt: new Date().toISOString(),
            allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"] as const,
            subjectContext: title,
            contextType: "artist_or_subject" as const,
            documentaryPhotograph: true,
          },
        },
      ],
    };
    const item = await manager.create(input);
    const replay = await manager.create(input);
    assert.equal(replay.id, item.id, "la clave editorial del día devuelve el mismo contenido");
    const reviewed = await manager.reviewInstagramPhoto(
      item.id,
      1,
      "fixture-human-reviewer",
      "approved",
      `La foto muestra a ${title} y su contexto está verificado para esta nota de prueba.`,
      true,
      true,
      true,
    );
    assert.equal(reviewed.assets[0]?.photoRights?.review.status, "approved");
    await manager.update(item.id, { status: "review" });
    await manager.update(item.id, { status: "approved" });
    const tooSoon = new Date(Date.now() + 60 * 60_000 - 1).toISOString();
    await assert.rejects(
      () => manager.update(item.id, { status: "scheduled", scheduledAt: tooSoon }),
      /al menos una hora de margen/i,
    );
    const scheduledAt = new Date(Date.now() + 60 * 60_000 + 1_000).toISOString();
    const scheduled = await manager.update(item.id, { status: "scheduled", scheduledAt });
    assert.equal(scheduled.status, "scheduled");
    assert.ok(Date.parse(scheduled.scheduledAt!) - Date.now() >= 60 * 60_000);
    return scheduled;
  };

  const first = await makeScheduledCandidate("Banda Aurora confirma un single");
  assert.equal(artDay(), "2026-12-18");
  await manager.publishDue();
  assert.equal(calls, 0, "la publicación no se adelanta al horario reservado");
  context.mock.timers.tick(60 * 60_000 + 1_000);
  await manager.publishDue();
  const published = await manager.required(first.id);
  assert.equal(published.status, "published");
  assert.equal(published.remoteIds.instagram, "fixture-media-1");
  await manager.publishDue();
  assert.equal(calls, 1, "una confirmación remota no se vuelve a enviar");

  context.mock.timers.tick(24 * 60 * 60_000);
  assert.equal(artDay(), "2026-12-19");
  failureMode = true;
  const nextDay = await makeScheduledCandidate("Banda Aurora anuncia una segunda novedad");
  context.mock.timers.tick(60 * 60_000 + 1_000);
  await manager.publishDue();
  const uncertain = await manager.required(nextDay.id);
  assert.equal(calls, 2);
  assert.equal(uncertain.instagramPublicationState, "uncertain");
  assert.equal(uncertain.nextAttemptAt, null);
  await manager.publishDue();
  assert.equal(calls, 2, "un intento reservado con respuesta incierta no se reenvía");
});

test("la programación publica sin revisión y evita un segundo envío manual", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-manual-post-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        calls += 1;
        return { instagram: "manual-remote-id" };
      },
    } as unknown as MetaPublisher,
  );
  const item = await manager.create({
    title: "Anuncio editorial de prueba",
    channels: ["instagram"],
    assets: [{ id: "art-1", url: "https://afterstage.test/cover.jpg", credit: "Kit de prensa" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  // Legacy row created before the scheduling preflight was added.
  await manager.store.update(item.id, { status: "scheduled", scheduledAt: "2020-01-01T00:00:00.000Z" });
  await manager.publishDue();
  const published = await manager.required(item.id);
  assert.equal(published.status, "published");
  assert.equal(published.remoteIds.instagram, "manual-remote-id");
  assert.equal(published.assets[0]?.photoRights, undefined);
  await assert.rejects(() => manager.publishInstagramOnAdminDecision(item.id), /Instagram ya publicó esta nota/i);
  assert.equal(calls, 1);
});

test("rechaza foto de archivo si el copy la presenta como un evento actual", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-photo-archive-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const item = await manager.create({
    title: "Banda Aurora en vivo hoy",
    instagramCopy: "Anoche en Niceto.",
    channels: ["instagram"],
    assets: [
      {
        id: "photo-archive",
        url: "https://afterstage.test/archive.jpg",
        credit: "Foto: Archivo Afterstage",
        photoRights: {
          sourceUrl: "https://afterstage.test/archive",
          creator: "Archivo Afterstage",
          license: "owned",
          licenseVersion: "internal-2026-11",
          licenseUrl: "https://afterstage.test/rights",
          termsUrl: "https://afterstage.test/terms",
          permissionType: "owned_work",
          evidenceUrl: "https://afterstage.test/evidence",
          evidenceCheckedAt: new Date().toISOString(),
          allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"],
          subjectContext: "Banda Aurora archivo",
          contextType: "event_archive",
          documentaryPhotograph: true,
        },
      },
    ],
  });
  await assert.rejects(
    () =>
      manager.reviewInstagramPhoto(
        item.id,
        1,
        "editor-1",
        "approved",
        "Foto de archivo de Banda Aurora.",
        true,
        true,
        true,
      ),
    /copy presenta el contenido como actual/,
  );
});

test("publica una programación aunque las fotos no tengan revisión de derechos", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-photo-scheduled-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => ({ instagram: "photo-after-review" }),
    } as unknown as MetaPublisher,
  );
  const item = await manager.create({
    title: "Banda Aurora Niceto",
    summary: "La banda tocó en Niceto.",
    channels: ["instagram"],
    assets: [
      {
        id: "photo-scheduled",
        url: "https://afterstage.test/photo.jpg",
        credit: "Foto: Archivo Afterstage",
        photoRights: {
          sourceUrl: "https://afterstage.test/photo-source",
          creator: "Fotógrafa",
          license: "by",
          licenseVersion: "4.0",
          licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
          termsUrl: "https://afterstage.test/terms",
          permissionType: "license_terms",
          evidenceUrl: "https://afterstage.test/evidence",
          evidenceCheckedAt: new Date().toISOString(),
          allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"],
          subjectContext: "Banda Aurora Niceto",
          contextType: "artist_or_subject",
          documentaryPhotograph: true,
        },
      },
    ],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  const scheduledAt = new Date(Date.now() + 60 * 60_000 + 1_000).toISOString();
  const approved = await manager.required(item.id);
  assert.deepEqual(
    instagramPhotoRightsReadiness(approved).assets.map(({ status }) => status),
    ["pending"],
  );
  await manager.update(item.id, { status: "scheduled", scheduledAt });
  await manager.store.update(item.id, { scheduledAt: new Date(Date.now() - 1000).toISOString() });
  await manager.publishDue();
  assert.equal((await manager.required(item.id)).status, "published");
});

test("crea y deduplica una placa de marca sin imágenes de entrada", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-brand-graphic-"));
  const mediaDirectory = await mkdtemp(path.join(os.tmpdir(), "afterstage-brand-graphic-files-"));
  context.after(() =>
    Promise.all([
      rm(directory, { recursive: true, force: true }),
      rm(mediaDirectory, { recursive: true, force: true }),
    ]),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("agenda-mensual");
  assert.ok(template);
  const manager = new ContentManager(
    new ContentStore(directory),
    undefined,
    undefined,
    new MediaAssetStore(mediaDirectory, "https://afterstage.test"),
  );
  const brief = {
    title: "Shows confirmados esta semana",
    summary: "Fechas verificadas en las fuentes oficiales.",
    instagramCopy: "Consultá las fechas confirmadas.",
    source: "https://afterstage.test/agenda",
    notes: "Fechas contrastadas con las páginas oficiales de cada evento.",
    tags: ["Agenda"],
    idempotencyKey: "instagram-brand-graphic:test",
  };
  const slides = [
    { eyebrow: "AGENDA AFTERSTAGE", title: "Shows confirmados", body: "Esta semana" },
    { eyebrow: "EN VIVO", title: "Banda Aurora", body: "Niceto · viernes" },
  ];
  const created = await manager.prepareEditorialGraphic(template, brief, slides);
  assert.equal(created.visualSource, "brand_graphic");
  assert.equal(created.assets.length, 2);
  assert.equal(
    created.assets.some((asset) => asset.photoRights),
    false,
  );
  assert.deepEqual(instagramPhotoRightsReadiness(created), { applicable: false, ready: true, assets: [] });
  await manager.update(created.id, { status: "review" });
  await manager.update(created.id, { status: "approved" });
  const scheduled = await manager.update(created.id, { status: "scheduled", scheduledAt: "2030-01-01T10:00:00.000Z" });
  assert.equal(scheduled.status, "scheduled");
  assert.equal(instagramPhotoRightsReadiness(scheduled).ready, true);
  const replay = await manager.prepareEditorialGraphic(template, brief, slides);
  assert.equal(replay.id, created.id);
  await assert.rejects(
    () => manager.prepareEditorialGraphic(template, { ...brief, title: "Otro título" }, slides),
    /clave de idempotencia ya se usó/,
  );
});

test("reclama una publicación para evitar duplicados concurrentes", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-claim-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const publisher = {
    publish: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { instagram: "published-1" };
    },
  } as unknown as MetaPublisher;
  const first = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const second = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const created = await first.create({
    title: "Publicación única",
    channels: ["website"],
  });
  await first.update(created.id, { status: "review" });
  await first.update(created.id, { status: "approved" });
  const results = await Promise.allSettled([first.publish(created.id), second.publish(created.id)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
});

test("una edición con estado leído antes del claim no puede liberar una publicación en curso", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-publish-edit-race-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const item = await manager.create({
    title: "Edición durante publicación",
    channels: ["instagram"],
    assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  const claim = await manager.store.claimForPublishing(item.id);
  assert.equal(claim?.status, "publishing");

  const staleWrite = await manager.store.updateIfStatus(item.id, "approved", {
    status: "scheduled",
    scheduledAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(staleWrite, undefined);
  await assert.rejects(
    () => manager.update(item.id, { status: "scheduled", scheduledAt: new Date(Date.now() + 60_000).toISOString() }),
    /publicación de Instagram está en curso/i,
  );
  assert.equal((await manager.required(item.id)).status, "publishing");
});

test("dos rutas concurrentes comparten el claim durable y envían Instagram una sola vez", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-race-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  let release!: () => void;
  let started!: () => void;
  const publishingStarted = new Promise<void>((resolve) => (started = resolve));
  const held = new Promise<void>((resolve) => (release = resolve));
  const publisher = {
    publish: async (_item: any, _dryRun: boolean, onContainer: any, onAttempt: any, onPublished: any) => {
      calls += 1;
      await onContainer("container-1");
      await onAttempt();
      started();
      await held;
      await onPublished("media-1");
      return { instagram: "media-1", containerId: "container-1" };
    },
  } as unknown as MetaPublisher;
  const first = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const second = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await first.create({
    title: "Carrera de publicación",
    channels: ["instagram"],
    assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
  });
  await first.update(item.id, { status: "review" });
  await first.update(item.id, { status: "approved" });

  const firstRequest = first.publishInstagramOnAdminDecision(item.id);
  await publishingStarted;
  const competingRequest = second.publishInstagramOnAdminDecision(item.id);
  release();
  const results = await Promise.allSettled([firstRequest, competingRequest]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(calls, 1);
  assert.equal((await first.required(item.id)).remoteIds.instagram, "media-1");
});

test("un timeout después de iniciar media_publish queda incierto y el scheduler no reintenta", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-timeout-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previous = {
    token: process.env.META_ACCESS_TOKEN,
    account: process.env.META_INSTAGRAM_ACCOUNT_ID,
    fetch: globalThis.fetch,
  };
  process.env.META_ACCESS_TOKEN = "fixture-token";
  process.env.META_INSTAGRAM_ACCOUNT_ID = "fixture-account";
  const requests: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/fixture-account/media") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: "container-timeout" }), { status: 200 });
    }
    if (url.includes("/container-timeout?fields=status_code")) {
      return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
    }
    if (url.endsWith("/fixture-account/media_publish")) {
      throw new Error("socket timeout after simulated Meta acceptance");
    }
    throw new Error(`Unexpected fixture request: ${url}`);
  }) as typeof fetch;
  context.after(() => {
    globalThis.fetch = previous.fetch;
    if (previous.token === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = previous.token;
    if (previous.account === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    else process.env.META_INSTAGRAM_ACCOUNT_ID = previous.account;
  });
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => undefined,
  } as any);
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({
    title: "Timeout ambiguo",
    channels: ["instagram"],
    assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });

  await assert.rejects(
    () => manager.publishInstagramOnAdminDecision(item.id),
    /resultado de Instagram es incierto.*revisá la cuenta/i,
  );
  const uncertain = await manager.required(item.id);
  assert.equal(uncertain.instagramPublicationState, "uncertain");
  assert.equal(uncertain.status, "failed");
  assert.equal(uncertain.nextAttemptAt, null);
  await manager.publishDue();
  await assert.rejects(() => manager.publishInstagramOnAdminDecision(item.id), /resultado de Instagram es incierto/i);
  assert.equal(requests.filter((request) => request.includes("/media_publish")).length, 1);
});

test("un intento legado con containerId se revisa antes de permitir otro media_publish", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-legacy-container-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        calls += 1;
        return { instagram: "duplicate-risk" };
      },
    } as unknown as MetaPublisher,
  );
  const item = await manager.create({
    title: "Revisar intento anterior",
    channels: ["instagram"],
    assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await manager.store.update(item.id, { status: "failed", containerId: "container-from-old-attempt" });

  await assert.rejects(() => manager.publish(item.id), /resultado de Instagram es incierto/i);
  assert.equal(calls, 0);
});

test("una nota ya publicada no se puede reprogramar para volver a enviarla", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-reschedule-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const publisher = {
    publish: async (_item: any, _dryRun: boolean, _onContainer: any, onAttempt: any, onPublished: any) => {
      await onAttempt();
      await onPublished("media-existing");
      return { instagram: "media-existing", containerId: "container-existing" };
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({
    title: "Nota que ya salió",
    channels: ["instagram"],
    assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await manager.publishInstagramOnAdminDecision(item.id);
  await assert.rejects(
    () => manager.update(item.id, { scheduledAt: new Date(Date.now() + 60_000).toISOString() }),
    /La nota ya se publicó/i,
  );
});

test("permite publicar y recompartir sin revisión de derechos", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-repost-instagram-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const calls: any[] = [];
  const publisher = {
    publish: async (item: any) => {
      calls.push(item);
      return { instagram: "reposted-media", containerId: "reposted-container" };
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const created = await manager.create({
    title: "Una nota publicada",
    summary: "Una bajada",
    body: "El cuerpo completo",
    channels: ["website", "instagram"],
    assets: [{ id: "foto", url: "https://example.com/foto.jpg", altText: "", credit: "" }],
  });
  await manager.update(created.id, { status: "review" });
  await manager.update(created.id, { status: "approved" });
  assert.equal((await manager.publish(created.id)).status, "published");

  const previousJwtSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "content-manager-repost-test-secret";
  const idempotency = { key: "repost-1", actorId: "admin-1" };
  await manager.store.update(created.id, { status: "published" });
  await manager.repostInstagram(created.id, false, idempotency);
  assert.equal(calls.length, 2);
  if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousJwtSecret;
});

test("rechaza crear contenidos en estados internos y programar sin fecha", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-validation-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  await assert.rejects(() => manager.create({ title: "Interno", status: "published" }), /comenzar como idea/);
  const item = await manager.create({ title: "Agenda" });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await assert.rejects(() => manager.update(item.id, { status: "scheduled" }), /fecha y hora/);
});

test("detecta duplicados exactos y notas muy similares, pero permite contenido distinto", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-duplicates-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  await manager.create({
    title: "Festival de invierno en Niceto",
    summary: "La escena independiente se reúne",
    body: "Crónica completa del festival y sus bandas.",
  });
  await assert.rejects(
    () => manager.create({ title: "Festival de invierno en Niceto", body: "Otra redacción" }),
    /duplicado detectado/,
  );
  const matches = await manager.findDuplicates({
    title: "Festival invierno Niceto",
    body: "La escena independiente se reúne. Crónica completa del festival y sus bandas.",
  });
  assert.ok(matches[0] && matches[0].score >= 0.45);
  const different = await manager.findDuplicates({
    title: "Entrevista a una banda",
    body: "Una conversación sobre música nueva y producción.",
  });
  assert.equal(different.length, 0);
});

test("actualiza y agrega métricas de Instagram por publicación", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-metrics-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const publisher = {
    getInstagramMetrics: async () => ({
      likes: 12,
      comments: 3,
      saves: 4,
      shares: 2,
      reach: 100,
      impressions: 140,
      plays: 0,
      totalInteractions: 21,
      fetchedAt: new Date().toISOString(),
    }),
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({ title: "Métricas Instagram", channels: ["instagram"] });
  const stored = await manager.store.update(item.id, { remoteIds: { instagram: "media-1" } });
  assert.ok(stored);
  await manager.refreshInstagramMetrics(item.id, false);
  const summary = await manager.instagramMetrics();
  assert.equal(summary.posts, 1);
  assert.equal(summary.totals.reach, 100);
  assert.equal(summary.totals.totalInteractions, 21);
});

test("guarda resultado de IA sin permitir que cambie el estado", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const ai = {
    generate: async () => ({
      title: "Título mejorado",
      summary: "Bajada",
      body: "Cuerpo",
      instagramCopy: "Copy",
      tags: ["under"],
    }),
  } as unknown as AiWriter;
  const manager = new ContentManager(new ContentStore(directory), ai, {} as MetaPublisher);
  const item = await manager.create({ title: "Borrador" });
  const updated = await manager.generate(item.id, "improve");
  assert.equal(updated.title, "Título mejorado");
  assert.equal(updated.status, "draft");
});

test("guarda una nota redactada por el agente como borrador sin publicarla", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-note-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));

  const note = await manager.createAgentNote({
    title: "La banda vuelve a escena",
    summary: "Una nueva fecha para la escena independiente.",
    body: "La banda vuelve a escena con un show en el barrio.",
    tags: ["música"],
  });

  assert.equal(note.title, "La banda vuelve a escena");
  assert.equal(note.status, "draft");
  assert.equal(note.body, "La banda vuelve a escena con un show en el barrio.");
});

test("crea notas MCP con imágenes y permite adjuntar más imágenes a una nota", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-note-media-"));
  const mediaDirectory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-note-media-files-"));
  context.after(() =>
    Promise.all([
      rm(directory, { recursive: true, force: true }),
      rm(mediaDirectory, { recursive: true, force: true }),
    ]),
  );
  const media = new MediaAssetStore(mediaDirectory, "https://afterstage.test");
  const manager = new ContentManager(new ContentStore(directory), undefined, undefined, media);
  const image = {
    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    mimeType: "image/png" as const,
  };

  const note = await manager.createAgentNote({
    title: "Nota con imagen",
    body: "Contenido con un medio adjunto.",
    images: [image],
  });
  assert.equal(note.assets.length, 1);
  assert.match(note.assets[0]!.url, /^https:\/\/afterstage\.test\/media\//);

  const updated = await manager.addImages(note.id, [image]);
  assert.equal(updated.assets.length, 2);
  assert.notEqual(updated.assets[0]!.localPath, updated.assets[1]!.localPath);
});

test("busca contexto editorial por título, cuerpo, etiquetas y fuente", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-search-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  await manager.create({
    title: "Festival Under",
    body: "Cobertura en Niceto",
    tags: ["festival", "indie"],
    source: "Prensa del festival",
  });
  await manager.create({
    title: "Otra nota",
    body: "Escena local",
    tags: ["rock"],
  });
  const result = await manager.search("festival indie");
  assert.equal(result.length, 1);
  assert.equal(result[0]?.source, "Prensa del festival");
});

test("marca fallo permanente y no reintenta errores de permisos", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-failure-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const publisher = {
    publish: async () => {
      throw new Error("token inválido");
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({
    title: "Falla",
    channels: ["instagram"],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await assert.rejects(() => manager.publish(item.id), /token inválido/);
  const failed = await manager.required(item.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.nextAttemptAt, null);
});

test("marca como permanente una URL de imagen vacía antes de Meta y no repite el mismo error", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-invalid-instagram-media-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const publisher = {
    publish: async () => {
      calls += 1;
      throw new InstagramMediaValidationError("Instagram requiere al menos una imagen con URL pública");
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({
    title: "Story sin URL del renderer",
    channels: ["instagram"],
    type: "story",
    assets: [{ id: "fixture-image", url: "https://afterstage.test/story.png", credit: "Fixture" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });

  await assert.rejects(() => manager.publish(item.id), /al menos una imagen con URL pública/);
  const failed = await manager.required(item.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.nextAttemptAt, null);
  await manager.publishDue();
  assert.equal(calls, 1);
});

test("publica canales y persiste ids remotos, slug web y container", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-success-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let savedContainer = "";
  const publisher = {
    publish: async (_item: unknown, _dry: boolean, callback?: (id: string) => Promise<void>) => {
      await callback?.("container-1");
      savedContainer = "container-1";
      return { instagram: "media-1" };
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({
    title: "Publicable",
    channels: ["website", "instagram"],
    assets: [
      {
        id: "f",
        url: "https://example.com/f.jpg",
        altText: "",
        credit: "Foto: Prensa",
        photoRights: {
          sourceUrl: "https://example.com/source",
          creator: "Prensa",
          license: "by",
          licenseVersion: "4.0",
          licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
          termsUrl: "https://example.com/terms",
          permissionType: "license_terms",
          evidenceUrl: "https://example.com/evidence",
          evidenceCheckedAt: new Date().toISOString(),
          allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"],
          subjectContext: "Publicable",
          contextType: "artist_or_subject",
          documentaryPhotograph: true,
        },
      },
    ],
  });
  await manager.reviewInstagramPhoto(
    item.id,
    1,
    "editor",
    "approved",
    "La foto muestra al artista de esta publicación.",
    true,
    true,
    true,
  );
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  const published = await manager.publish(item.id);
  assert.equal(savedContainer, "container-1");
  assert.equal(published.remoteIds.instagram, "media-1");
  assert.equal(published.remoteIds.website, published.slug);
  assert.equal(published.publishedMediaId, "media-1");
});

test("publica una Story renderizada por flujo normal una vez y persiste el remote ID de Meta", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-rendered-story-publish-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previous = {
    token: process.env.META_ACCESS_TOKEN,
    account: process.env.META_INSTAGRAM_ACCOUNT_ID,
    fetch: globalThis.fetch,
  };
  process.env.META_ACCESS_TOKEN = "fixture-token";
  process.env.META_INSTAGRAM_ACCOUNT_ID = "fixture-account";
  const calls: Array<{ url: string; body: URLSearchParams }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ url, body });
    if (url.endsWith("/fixture-account/media")) return new Response(JSON.stringify({ id: "normal-story-container" }));
    if (url.includes("/normal-story-container?fields=status_code"))
      return new Response(JSON.stringify({ status_code: "FINISHED" }));
    if (url.endsWith("/fixture-account/media_publish"))
      return new Response(JSON.stringify({ id: "normal-story-remote-id" }));
    throw new Error(`Unexpected fixture request: ${url}`);
  }) as typeof fetch;
  context.after(() => {
    globalThis.fetch = previous.fetch;
    if (previous.token === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = previous.token;
    if (previous.account === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    else process.env.META_INSTAGRAM_ACCOUNT_ID = previous.account;
  });
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => undefined,
  } as any);
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const renderedUrl = "https://afterstage.ar/media/story-rendered-fixture.png";
  const story = await manager.create({
    title: "Story fixture",
    type: "story",
    channels: ["instagram"],
    instagramCopy: "Story de prueba sintética.",
    socialTemplateId: "historia-en-vivo:v1",
    socialRenderedAt: "2026-12-31T13:43:27.350Z",
    assets: [
      {
        id: "rendered-story",
        url: renderedUrl,
        localPath: "story-rendered-fixture.png",
        mediaType: "image",
        altText: "Imagen renderizada de fixture.",
        credit: "Fixture",
        photoRights: {
          sourceUrl: "https://example.test/source",
          evidenceUrl: "https://example.test/license",
          creator: "Fixture",
          license: "Fixture permission",
          licenseVersion: "1",
          licenseUrl: "https://example.test/license",
          permissionType: "license_terms",
          termsUrl: "https://example.test/license",
          evidenceCheckedAt: "2026-12-31T13:43:27.350Z",
          allowedUses: ["instagram", "adaptation", "commercial", "platform_sublicense"],
          subjectContext: "Fixture image context.",
          contextType: "illustrative_context",
          documentaryPhotograph: true,
          review: { status: "pending" },
        },
      },
    ],
  });
  await manager.update(story.id, { status: "review" });
  await manager.update(story.id, { status: "approved" });

  const published = await manager.publish(story.id);
  assert.equal(published.status, "published");
  assert.equal(published.containerId, "normal-story-container");
  assert.equal(published.remoteIds.instagram, "normal-story-remote-id");
  assert.equal(calls[0]?.body.get("image_url"), renderedUrl);
  assert.equal(calls[0]?.body.get("media_type"), "STORIES");
  assert.equal(published.assets[0]?.photoRights?.review.status, "pending");
  await assert.rejects(() => manager.publish(story.id), /ya publicó esta nota/i);
  assert.equal(calls.filter(({ url }) => url.endsWith("/fixture-account/media")).length, 1);
  assert.equal(calls.filter(({ url }) => url.endsWith("/fixture-account/media_publish")).length, 1);
});

test("programa reintento para errores transitorios", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-retry-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const publisher = {
    publish: async () => {
      throw new Error("servicio temporalmente no disponible");
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), {} as AiWriter, publisher);
  const item = await manager.create({
    title: "Reintento",
    channels: ["instagram"],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await assert.rejects(() => manager.publish(item.id), /temporalmente/);
  const retried = await manager.required(item.id);
  assert.equal(retried.status, "scheduled");
  assert.equal(retried.attempts, 1);
  assert.ok(retried.nextAttemptAt);
});

test("noticias e historias editoriales generan JPEG reales en borrador, sin publicar", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-editorial-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => assert.fail("No debe publicar una pieza con revisión pendiente"),
    } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const feedTemplate = await templates.findBySlug("noticia-musical");
  const storyTemplate = await templates.findBySlug("noticia-musical-historia");
  assert.ok(feedTemplate);
  assert.ok(storyTemplate);
  const copy = {
    title: "Nuevo tema de una banda argentina",
    summary: "El sello confirmó el estreno.",
    instagramCopy: "El sello confirmó el estreno del nuevo tema.",
    source: "https://example.com/anuncio",
    tags: ["música"],
  };
  const post = await manager.prepareEditorialGraphic(
    feedTemplate,
    { ...copy, notes: "Revisión pendiente", idempotencyKey: "test-feed" },
    [{ eyebrow: "NOVEDAD MUSICAL", title: copy.title, body: copy.summary }],
    "jpeg",
  );
  assert.ok(post.assets[0]!.altText.startsWith("[Plantilla:noticia-musical]"));
  assert.deepEqual(await new MetaPublisher().publish(post, true), { instagram: `dry-run-${post.id}` });
  const input = {
    ...copy,
    title: "El estreno en una historia",
    headline: "La banda tiene un nuevo tema",
    body: "El sello confirmó el estreno.",
    sourceLabel: "Sello de prueba",
    idempotencyKey: "test-story",
  };
  const story = await manager.prepareEditorialStoryDraft(storyTemplate, input);
  assert.equal((await manager.prepareEditorialStoryDraft(storyTemplate, input)).id, story.id);
  for (const [item, type, height] of [
    [post, "post", 1350],
    [story, "story", 1920],
  ] as const) {
    assert.equal(item.type, type);
    assert.equal(item.status, "draft");
    assert.equal(item.publishedAt, null);
    assert.equal(item.scheduledAt, null);
    assert.equal(item.assets.length, 1);
    const metadata = await sharp(path.join(directory, item.assets[0]!.localPath)).metadata();
    assert.equal(metadata.format, "jpeg");
    assert.equal(metadata.space, "srgb");
    assert.equal(metadata.width, 1080);
    assert.equal(metadata.height, height);
  }
});

test("crear pieza de story usa composición editorial idempotente para retrato, banda y foto horizontal", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-story-entrypoint-parity-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    { publish: async () => assert.fail("La creación de un fixture no debe publicar") } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical-historia");
  assert.ok(template);
  const fixtures = [
    { name: "retrato", width: 640, height: 1200, color: "#c83452" },
    { name: "banda", width: 960, height: 640, color: "#276c9a" },
    { name: "horizontal", width: 1280, height: 720, color: "#4b843c" },
  ];
  for (const fixture of fixtures) {
    const bytes = await sharp({
      create: { width: fixture.width, height: fixture.height, channels: 3, background: fixture.color },
    })
      .jpeg()
      .toBuffer();
    const input = {
      type: "story",
      templateId: template.id,
      title: `Novedad musical ${fixture.name}`,
      instagramCopy: `Copy de prueba ${fixture.name}`,
      slides: [
        {
          image: {
            base64: bytes.toString("base64"),
            mimeType: "image/jpeg",
            altText: `Fixture ${fixture.name}`,
            credit: "Crédito sintético",
          },
          text: "La banda anunció una fecha nueva para su gira.",
        },
      ],
      source: "Revista Musical",
      photographer: "Crédito sintético",
    };
    const created = await manager.createInstagramSocialPublication(input, `fixture-${fixture.name}`, template);
    const retry = await manager.createInstagramSocialPublication(input, `fixture-${fixture.name}`, template);
    assert.equal(created.id, retry.id);
    assert.equal(created.status, "draft");
    assert.equal(created.type, "story");
    const metadata = await sharp(await readFile(path.join(directory, created.assets[0]!.localPath))).metadata();
    assert.equal(metadata.width, 1080);
    assert.equal(metadata.height, 1920);
    assert.match(created.assets[0]!.altText, new RegExp(fixture.name));
  }
});

test("el feed editorial con foto produce carrusel JPEG ordenado y conserva derechos y ALT", async (context) => {
  const previousReviewFlag = process.env.EDITORIAL_AI_REVIEW_ENABLED;
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "true";
  context.after(() => {
    if (previousReviewFlag === undefined) delete process.env.EDITORIAL_AI_REVIEW_ENABLED;
    else process.env.EDITORIAL_AI_REVIEW_ENABLED = previousReviewFlag;
  });
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-editorial-carousel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let publications = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        publications++;
        return { instagram: "fixture-daily-media" };
      },
    } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical");
  assert.ok(template);
  const photoRights = {
    sourceUrl: "https://label.example/images/artist.jpg",
    creator: "Foto de prensa de prueba",
    license: "Permiso de prensa verificable",
    licenseVersion: "2026-12",
    licenseUrl: "https://label.example/terms",
    termsUrl: "https://label.example/terms",
    permissionType: "written_permission" as const,
    evidenceUrl: "https://label.example/press-release",
    evidenceCheckedAt: new Date().toISOString(),
    allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"] as Array<
      "instagram" | "commercial" | "adaptation" | "platform_sublicense"
    >,
    subjectContext: "Artista de prueba y lanzamiento musical",
    contextType: "artist_or_subject" as const,
    documentaryPhotograph: true,
    review: { status: "pending" as const },
  };
  const image = await sharp({ create: { width: 640, height: 800, channels: 3, background: "#fff" } })
    .jpeg()
    .toBuffer();
  const secondImage = await sharp({ create: { width: 640, height: 800, channels: 3, background: "#147" } })
    .jpeg()
    .toBuffer();
  const secondPhotoRights = {
    ...photoRights,
    sourceUrl: "https://label.example/images/artist-stage.jpg",
    evidenceUrl: "https://label.example/second-release",
  };
  const secondPhoto = {
    buffer: secondImage,
    imageUrl: "https://label.example/images/artist-stage.jpg",
    sourcePageUrl: "https://label.example/second-release",
    altText: "Grilla oficial del festival.",
    credit: "Foto de prensa de prueba 2",
    photoRights: secondPhotoRights,
  };
  const carousel = await manager.prepareEditorialPressGraphic(
    template,
    {
      title: "La banda confirma un nuevo álbum",
      summary: "El lanzamiento llegará en marzo.",
      body: "La banda confirmó el álbum y su fecha de salida.",
      instagramCopy: "La banda anunció el lanzamiento para marzo.",
      tags: ["música"],
      source: "https://label.example/news",
      sourceLabel: "Sello de prueba",
      idempotencyKey: "weekly-news:2026-12-20",
      notes: "Borrador para revisión.",
      carouselSlides: [
        { title: "La fecha", body: "El lanzamiento está previsto para marzo." },
        { title: "El anuncio", body: "El sello confirmó la salida del nuevo álbum." },
      ],
    },
    {
      buffer: image,
      imageUrl: "https://label.example/images/artist.jpg",
      sourcePageUrl: "https://label.example/press-release",
      altText: "La banda durante la sesión fotográfica oficial del lanzamiento.",
      credit: "Foto de prensa de prueba",
      photoRights,
    },
    [secondPhoto],
  );
  assert.equal(carousel.type, "carousel");
  assert.equal(carousel.status, "draft");
  assert.equal(carousel.assets.length, 4);
  assert.deepEqual(template.visualStyle.palette, {
    background: "#111114",
    foreground: "#f4f0e8",
    accent: "#7b35ff",
    overlay: "#080808",
  });
  assert.ok(carousel.assets.every((asset) => asset.altText.startsWith("[Plantilla:noticia-musical]")));
  assert.match(carousel.assets[0]!.altText, /sesión fotográfica oficial/);
  assert.equal(carousel.assets[0]!.photoRights?.review.status, "pending");
  assert.match(carousel.assets[1]!.altText, /Grilla oficial/);
  assert.match(carousel.assets[2]!.altText, /La fecha/);
  assert.equal(carousel.assets[1]!.photoRights?.review.status, "pending");
  assert.equal(carousel.socialSlides?.length, 2);
  assert.deepEqual(await new MetaPublisher().publish(carousel, true), { instagram: `dry-run-${carousel.id}` });
  for (const asset of carousel.assets) {
    const metadata = await sharp(path.join(directory, asset.localPath)).metadata();
    assert.equal(metadata.format, "jpeg");
    assert.equal(metadata.width, 1080);
    assert.equal(metadata.height, 1350);
  }
  assert.deepEqual(template.visualStyle.palette, {
    background: "#111114",
    foreground: "#f4f0e8",
    accent: "#7b35ff",
    overlay: "#080808",
  });
  const replay = await manager.prepareEditorialPressGraphic(
    template,
    {
      title: "La banda confirma un nuevo álbum",
      summary: "El lanzamiento llegará en marzo.",
      body: "La banda confirmó el álbum y su fecha de salida.",
      instagramCopy: "La banda anunció el lanzamiento para marzo.",
      tags: ["música"],
      source: "https://label.example/news",
      sourceLabel: "Sello de prueba",
      idempotencyKey: "weekly-news:2026-12-20",
      notes: "Borrador para revisión.",
      carouselSlides: [
        { title: "La fecha", body: "El lanzamiento está previsto para marzo." },
        { title: "El anuncio", body: "El sello confirmó la salida del nuevo álbum." },
      ],
    },
    {
      buffer: image,
      imageUrl: "https://label.example/images/artist.jpg",
      sourcePageUrl: "https://label.example/press-release",
      altText: "La banda durante la sesión fotográfica oficial del lanzamiento.",
      credit: "Foto de prensa de prueba",
      photoRights,
    },
    [secondPhoto],
  );
  assert.equal(replay.id, carousel.id);
  assert.equal((await manager.required(carousel.id)).assets.length, 4);
  await assert.rejects(() => manager.publishDailyEditorial(carousel.id, "2026-12-21"), /foto o afiche original/);
  for (const slide of [1, 2]) {
    const current = await manager.required(carousel.id);
    await manager.reviewInstagramPhotoAsAi({
      publicationId: carousel.id,
      slideNumber: slide,
      reviewerId: "fixture-dot",
      decision: "approved",
      relevanceNotes: "La foto documenta el lanzamiento musical y corresponde a la banda del anuncio.",
      isAuthenticPhotoVerified: true,
      contextVerified: true,
      isLicenseVerified: true,
      expectedUpdatedAt: current.updatedAt,
      idempotencyKey: `rights:fixture-feed-${slide}`,
    });
  }
  const currentCarousel = await manager.required(carousel.id);
  const revision = publicationRevisionFor(currentCarousel);
  assert.ok(revision);
  await manager.reviewDailyEditorialCandidate({
    id: carousel.id,
    expectedRevision: revision,
    decision: "accepted",
    reason: "Fuente, datos, créditos y visual coinciden con la preview.",
    reviewerId: "dot-reviewer-fixture",
    idempotencyKey: "review:feed:accepted1",
  });
  const published = await manager.publishDailyEditorial(carousel.id, "2026-12-20");
  assert.equal(published.status, "published");
  assert.equal(published.remoteIds.instagram, "fixture-daily-media");
  await manager.publishDailyEditorial(carousel.id, "2026-12-20");
  assert.equal(publications, 1);
});

test("un borrador necesita una foto real, pero no una revisión de derechos para publicar", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-editorial-photo-required-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    { publish: async () => ({ instagram: "fixture-media" }) } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical");
  assert.ok(template);
  const copy = {
    title: "La banda confirma un nuevo álbum",
    summary: "El lanzamiento llegará en marzo.",
    instagramCopy: "La banda anunció el lanzamiento para marzo.",
    source: "https://label.example/news",
    tags: ["música", "Foto real pendiente"],
    notes: "Foto real pendiente. El carrusel no se puede aprobar ni publicar hasta adjuntar un original válido.",
    idempotencyKey: "editorial-photo-required-fixture",
  };
  const draft = await manager.prepareEditorialGraphic(
    template,
    copy,
    [
      { eyebrow: "EL DATO", title: "La fecha", body: "El lanzamiento está previsto para marzo." },
      { eyebrow: "CONTEXTO", title: "El anuncio", body: "El sello confirmó la salida del nuevo álbum." },
    ],
    "jpeg",
    true,
  );
  assert.equal(draft.requiresRealPhoto, true);
  await manager.update(draft.id, { status: "review" });
  await assert.rejects(() => manager.update(draft.id, { status: "approved" }), /no se puede aprobar ni programar/);
  await assert.rejects(() => manager.publish(draft.id), /requiere una foto real/);
  await assert.rejects(() => manager.update(draft.id, { requiresRealPhoto: false }), /solo puede definirlo/);
  const rights = {
    sourceUrl: "https://label.example/images/artist.jpg",
    creator: "Foto de prensa de prueba",
    license: "Permiso de prensa verificable",
    licenseVersion: "2026-12",
    licenseUrl: "https://label.example/terms",
    termsUrl: "https://label.example/terms",
    permissionType: "written_permission" as const,
    evidenceUrl: "https://label.example/press-release",
    evidenceCheckedAt: new Date().toISOString(),
    allowedUses: ["instagram" as const],
    subjectContext: "Artista de prueba y lanzamiento musical",
    contextType: "artist_or_subject" as const,
    documentaryPhotograph: true,
  };
  const image = await sharp({ create: { width: 640, height: 800, channels: 3, background: "#777" } })
    .jpeg()
    .toBuffer();
  const attached = await manager.addImages(draft.id, [
    {
      base64: image.toString("base64"),
      mimeType: "image/jpeg",
      altText: "Foto oficial de la banda durante la sesión del álbum.",
      credit: "Foto de prensa de prueba",
      photoRights: rights,
    },
  ]);
  assert.equal(attached.requiresRealPhoto, false);
  assert.equal(attached.visualSource, "photograph");
  assert.equal(attached.socialSlides?.length, 1);
  await manager.update(draft.id, { status: "approved" });
  assert.equal((await manager.publish(draft.id)).status, "published");
});

test("la revisión IA exige bandera, revisión vigente, decisión idempotente y aceptación antes de publicar stories", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-editorial-review-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previousFlag = process.env.EDITORIAL_AI_REVIEW_ENABLED;
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "false";
  context.after(() => {
    if (previousFlag === undefined) delete process.env.EDITORIAL_AI_REVIEW_ENABLED;
    else process.env.EDITORIAL_AI_REVIEW_ENABLED = previousFlag;
  });
  let publications = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        publications += 1;
        return { instagram: "fixture-story-media" };
      },
    } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical-historia");
  assert.ok(template);
  const legacyOccupant = await manager.create({
    type: "story",
    title: "Story nativa histórica del primer slot",
    summary: "Fixture ya publicado para ocupar el primer slot del día.",
    channels: ["instagram"],
    idempotencyKey: "daily-news-story:2026-12-30:slot-1",
  });
  await manager.store.update(legacyOccupant.id, {
    status: "published",
    remoteIds: { instagram: "fixture-legacy-slot-1" },
  });
  const story = await manager.prepareEditorialStoryDraft(template, {
    title: "La banda anunció una fecha en Buenos Aires",
    summary: "El show será el 20 de marzo.",
    headline: "La banda tocará en Buenos Aires",
    body: "El show será el 20 de marzo · Fuente: Sello",
    instagramCopy: "La banda confirmó una fecha.",
    source: "https://label.example/news",
    sourceLabel: "Sello",
    tags: ["música"],
    idempotencyKey: "daily-news-story:2026-12-30",
  });
  assert.equal((await manager.publishDailyEditorialStory(story.id, "2026-12-30")).status, "draft");
  assert.equal(publications, 0);
  const firstRevision = publicationRevisionFor(story);
  assert.ok(firstRevision);
  await assert.rejects(
    () =>
      manager.reviewDailyEditorialCandidate({
        id: story.id,
        expectedRevision: firstRevision,
        decision: "accepted",
        reason: "Hechos correctos y preview pertinente.",
        reviewerId: "dot-reviewer",
        idempotencyKey: "review:story:attempt1",
      }),
    (error) => error instanceof EditorialReviewError && error.reason === "disabled",
  );
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "true";
  await manager.update(story.id, { instagramCopy: "La banda confirmó el show del 20 de marzo." });
  await assert.rejects(
    () =>
      manager.reviewDailyEditorialCandidate({
        id: story.id,
        expectedRevision: firstRevision,
        decision: "accepted",
        reason: "Hechos correctos y preview pertinente.",
        reviewerId: "dot-reviewer",
        idempotencyKey: "review:story:stale",
      }),
    (error) => error instanceof EditorialReviewError && error.reason === "stale_revision",
  );
  const queue = await manager.listDailyEditorialReviewQueue();
  const current = queue.find((candidate) => candidate.id === story.id);
  assert.ok(current);
  const currentRevision = current.revision;
  assert.ok(currentRevision);
  const rejected = await manager.reviewDailyEditorialCandidate({
    id: story.id,
    expectedRevision: currentRevision,
    decision: "rejected",
    reason: "La fuente no sustenta el dato práctico del copy.",
    reviewerId: "dot-reviewer",
    idempotencyKey: "review:story:reject1",
  });
  assert.equal(rejected.status, "draft");
  const rejectedRetry = await manager.reviewDailyEditorialCandidate({
    id: story.id,
    expectedRevision: currentRevision,
    decision: "rejected",
    reason: "La fuente no sustenta el dato práctico del copy.",
    reviewerId: "dot-reviewer",
    idempotencyKey: "review:story:reject1",
  });
  assert.equal(rejectedRetry.editorialAiReview?.reviewerId, "dot-reviewer");
  await assert.rejects(
    () =>
      manager.reviewDailyEditorialCandidate({
        id: story.id,
        expectedRevision: currentRevision,
        decision: "accepted",
        reason: "La misma clave no puede cambiar el resultado del dictamen.",
        reviewerId: "dot-reviewer",
        idempotencyKey: "review:story:reject1",
      }),
    (error) => error instanceof EditorialReviewError && error.reason === "conflict",
  );
  await assert.rejects(
    () =>
      manager.reviewDailyEditorialCandidate({
        id: story.id,
        expectedRevision: currentRevision,
        decision: "accepted",
        reason: "La revisión debería haber sido regenerada.",
        reviewerId: "dot-reviewer",
        idempotencyKey: "review:story:conflicting",
      }),
    (error) => error instanceof EditorialReviewError && error.reason === "conflict",
  );
  await manager.update(story.id, { instagramCopy: "La banda tocará en Buenos Aires el 20 de marzo." });
  const regenerated = (await manager.listDailyEditorialReviewQueue()).find((candidate) => candidate.id === story.id);
  assert.ok(regenerated);
  assert.ok(regenerated.revision);
  const accepted = await manager.reviewDailyEditorialCandidate({
    id: story.id,
    expectedRevision: regenerated.revision,
    decision: "accepted",
    reason: "Hechos y fuente coinciden; visual y formato válidos.",
    reviewerId: "dot-reviewer",
    idempotencyKey: "review:story:accept2",
  });
  assert.equal(accepted.status, "approved");
  assert.equal(accepted.editorialLaneKey, "daily-news-story:2026-12-30:accepted-slot-2");
  assert.equal(accepted.editorialAiReview?.revision, regenerated.revision);
  const acceptedRetry = await manager.reviewDailyEditorialCandidate({
    id: story.id,
    expectedRevision: regenerated.revision,
    decision: "accepted",
    reason: "Hechos y fuente coinciden; visual y formato válidos.",
    reviewerId: "dot-reviewer",
    idempotencyKey: "review:story:accept2",
  });
  assert.equal(acceptedRetry.status, "approved");
  const schedulerCandidates = await manager.dailyEditorialReviewCandidates("2026-12-30");
  const schedulerStories = schedulerCandidates
    .filter((candidate) => candidate.type === "story" && candidate.status !== "published")
    .slice(0, 2);
  assert.deepEqual(
    schedulerStories.map((candidate) => candidate.id),
    [story.id],
  );
  const scheduledPublished = await manager.publishDailyEditorialStory(schedulerStories[0]!.id, "2026-12-30");
  assert.equal(scheduledPublished.status, "published");
  assert.equal(
    (await manager.publishDailyEditorialStory(story.id, "2026-12-30")).remoteIds.instagram,
    "fixture-story-media",
  );
  assert.equal(publications, 1);
});

test("acepta candidatos alternativos del scheduler sin confundir feed y story", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-editorial-review-fallback-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previousFlag = process.env.EDITORIAL_AI_REVIEW_ENABLED;
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "true";
  context.after(() => {
    if (previousFlag === undefined) delete process.env.EDITORIAL_AI_REVIEW_ENABLED;
    else process.env.EDITORIAL_AI_REVIEW_ENABLED = previousFlag;
  });
  let publications = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        publications += 1;
        return { instagram: "fixture-story-slot-3" };
      },
    } as unknown as MetaPublisher,
  );
  const preview = {
    channels: ["instagram" as const],
    instagramCopy: "Una pieza alternativa verificable.",
    socialTemplateId: "fixture-template",
    socialTemplateVersion: 1,
    socialRenderedAt: "2026-12-31T12:00:00.000Z",
    assets: [
      {
        id: "fixture-image",
        url: "https://afterstage.test/fixture.jpg",
        altText: "Foto pertinente.",
        credit: "Fixture",
        photoRights: {
          sourceUrl: "https://source.test/fixture-photo",
          creator: "Fixture",
          license: "Public domain",
          licenseVersion: "PD",
          licenseUrl: "https://source.test/fixture-photo",
          termsUrl: "https://source.test/fixture-photo",
          permissionType: "license_terms" as const,
          evidenceUrl: "https://source.test/fixture-photo",
          evidenceCheckedAt: new Date().toISOString(),
          allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"] as const,
          subjectContext: "Alternativa de prueba",
          contextType: "artist_or_subject" as const,
          documentaryPhotograph: true,
        },
      },
    ],
  };
  const feed = await manager.create({
    ...preview,
    type: "carousel",
    title: "Alternativa de feed de prueba",
    idempotencyKey: `weekly-news:2026-12-31:feed-review-${"a".repeat(12)}`,
  });
  const story = await manager.create({
    ...preview,
    type: "story",
    title: "Alternativa de historia de prueba",
    idempotencyKey: "daily-news-story:2026-12-31:slot-3",
  });
  for (const [item, key] of [
    [feed, "review:feed-fallback"],
    [story, "review:story-fallback"],
  ] as const) {
    const current = await manager.required(item.id);
    const rightsReviewed = await manager.reviewInstagramPhotoAsAi({
      publicationId: item.id,
      slideNumber: 1,
      reviewerId: "synthetic-dot",
      decision: "approved",
      relevanceNotes: "La foto es auténtica y corresponde al tema de la alternativa de prueba.",
      isAuthenticPhotoVerified: true,
      contextVerified: true,
      isLicenseVerified: true,
      expectedUpdatedAt: current.updatedAt,
      idempotencyKey: `${key}:photo-rights`,
    });
    const revision = publicationRevisionFor(rightsReviewed);
    assert.ok(revision);
    await manager.reviewDailyEditorialCandidate({
      id: item.id,
      expectedRevision: revision,
      decision: "accepted",
      reason: "La pieza sintética cumple hechos, visual y formato.",
      reviewerId: "synthetic-dot",
      idempotencyKey: key,
    });
  }
  const due = await manager.dailyEditorialReviewCandidates("2026-12-31");
  assert.deepEqual(due.map((item) => item.id).sort(), [feed.id, story.id].sort());
  const publishedStory = await manager.publishDailyEditorialStory(story.id, "2026-12-31");
  assert.equal(publishedStory.status, "published");
  assert.equal(publishedStory.remoteIds.instagram, "fixture-story-slot-3");
  assert.equal(publications, 1);
});

test("recupera solo el error histórico sin resultado remoto, reinicia reintentos y vuelve a draft sin aprobar", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-legacy-story-recovery-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const story = await manager.create({
    title: "Story de recuperación fixture",
    type: "story",
    channels: ["instagram"],
    instagramCopy: "Anuncio de fixture comprobable.",
    socialTemplateId: "historia-en-vivo:v1",
    socialRenderedAt: "2026-12-31T13:43:27.350Z",
    idempotencyKey: "daily-news-story:2026-12-31",
    assets: [
      {
        id: "rendered-story-fixture",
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
  const revision = publicationRevisionFor(story);
  assert.ok(revision);

  const recovered = await manager.recoverLegacyRenderedStoryPublicationFailure(story.id, revision);
  assert.equal(recovered.status, "draft");
  assert.equal(recovered.attempts, 0);
  assert.equal(recovered.lastError, null);
  assert.equal(recovered.nextAttemptAt, null);
  assert.equal(recovered.containerId, null);
  assert.deepEqual(recovered.remoteIds, {});
  await manager.update(story.id, { status: "review" });
  await assert.rejects(() => manager.update(story.id, { status: "approved" }), /cambió desde la revisión/i);
  await assert.rejects(
    () => manager.recoverLegacyRenderedStoryPublicationFailure(story.id, revision),
    /no coincide con la recuperación segura/i,
  );
});

test("no recupera otra falla, revisión obsoleta ni un intento con container o ID remoto", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-unsafe-story-recovery-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const createFailed = async (idempotencyKey: string, patch: Record<string, unknown> = {}) => {
    const topic = idempotencyKey.endsWith("30")
      ? { title: "Duki confirma un show distinto en Córdoba", copy: "Duki toca en Córdoba el 3 de abril." }
      : idempotencyKey.endsWith("29")
        ? { title: "Festival Aurora publica su grilla completa", copy: "Aurora anuncia su programación anual." }
        : { title: "Marilina Bertoldi presenta un álbum nuevo", copy: "La artista estrena canciones inéditas." };
    const story = await manager.create({
      title: topic.title,
      type: "story",
      channels: ["instagram"],
      instagramCopy: topic.copy,
      socialTemplateId: "historia-en-vivo:v1",
      socialRenderedAt: "2026-12-31T13:43:27.350Z",
      idempotencyKey,
      assets: [
        {
          id: `asset-${idempotencyKey}`,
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
      ...patch,
    });
    return story;
  };
  const otherFailure = await createFailed("daily-news-story:2026-12-30", { lastError: "Token inválido" });
  const otherRevision = publicationRevisionFor(otherFailure)!;
  await assert.rejects(
    () => manager.recoverLegacyRenderedStoryPublicationFailure(otherFailure.id, otherRevision),
    /no coincide con la recuperación segura/i,
  );
  const remoteOutcome = await createFailed("daily-news-story:2026-12-29", {
    containerId: "fixture-container",
    remoteIds: { instagram: "fixture-media" },
  });
  const remoteRevision = publicationRevisionFor(remoteOutcome)!;
  await assert.rejects(
    () => manager.recoverLegacyRenderedStoryPublicationFailure(remoteOutcome.id, remoteRevision),
    /no coincide con la recuperación segura/i,
  );
  const stale = await createFailed("daily-news-story:2026-12-28");
  await assert.rejects(
    () => manager.recoverLegacyRenderedStoryPublicationFailure(stale.id, "f".repeat(64)),
    /cambió desde la revisión/i,
  );
});

test("la cola de historias admite el segundo slot diario y lo publica una sola vez tras aceptar su revisión", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-story-slot-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const oldFlag = process.env.EDITORIAL_AI_REVIEW_ENABLED;
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "true";
  context.after(() => {
    if (oldFlag === undefined) delete process.env.EDITORIAL_AI_REVIEW_ENABLED;
    else process.env.EDITORIAL_AI_REVIEW_ENABLED = oldFlag;
  });
  let publications = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        publications += 1;
        return { instagram: "fixture-story-slot-2" };
      },
    } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical-historia");
  assert.ok(template);
  const story = await manager.prepareEditorialStoryDraft(template, {
    title: "Festival confirma segunda fecha en Córdoba",
    summary: "La nueva fecha será el sábado 14 de marzo.",
    headline: "El festival suma Córdoba",
    body: "La segunda fecha será el sábado 14 de marzo · Fuente: Prensa",
    instagramCopy: "El festival suma una fecha en Córdoba.",
    source: "https://press.example/festival",
    sourceLabel: "Prensa",
    tags: ["música", "festivals"],
    idempotencyKey: "afterstage-story-20261230-festival-cordoba-v1",
  });
  const admittedStory = await manager.admitExistingDraftToEditorialReview({
    id: story.id,
    day: "2026-12-30",
    dayType: "normal",
    expectedUpdatedAt: story.updatedAt,
  });
  assert.equal(admittedStory.idempotencyKey, "afterstage-story-20261230-festival-cordoba-v1");
  assert.equal(
    admittedStory.editorialLaneKey,
    "daily-news-story:2026-12-30:story-review-" + createHash("sha256").update(story.id).digest("hex").slice(0, 12),
  );
  const admittedReplay = await manager.admitExistingDraftToEditorialReview({
    id: story.id,
    day: "2026-12-30",
    dayType: "normal",
    expectedUpdatedAt: admittedStory.updatedAt,
  });
  assert.equal(admittedReplay.updatedAt, admittedStory.updatedAt);
  const storyQueue = await manager.listDailyEditorialReviewQueue(50, "story");
  assert.ok(storyQueue.some((candidate) => candidate.id === story.id));
  assert.equal(
    (await manager.listDailyEditorialReviewQueue(50, "feed")).some((candidate) => candidate.id === story.id),
    false,
  );
  const current = storyQueue.find((candidate) => candidate.id === story.id);
  assert.ok(current?.revision);
  const accepted = await manager.reviewDailyEditorialCandidate({
    id: story.id,
    expectedRevision: current.revision,
    decision: "accepted",
    reason: "Fuente, fecha, tema y formato de historia verificados.",
    reviewerId: "dot-reviewer",
    idempotencyKey: "review:story:slot2:accept",
  });
  assert.equal(accepted.status, "approved");
  assert.equal(accepted.editorialAiReview?.revision, current.revision);
  assert.equal(instagramPhotoRightsReadiness(accepted).ready, true);
  assert.ok(
    (await manager.dailyEditorialReviewCandidates("2026-12-30")).some((candidate) => candidate.id === story.id),
  );
  const schedulerCandidates = await manager.dailyEditorialReviewCandidates("2026-12-30");
  const schedulerStories = schedulerCandidates
    .filter((candidate) => candidate.type === "story" && candidate.status !== "published")
    .slice(0, 2);
  assert.deepEqual(
    schedulerStories.map((candidate) => candidate.id),
    [story.id],
  );
  assert.equal((await manager.publishDailyEditorialStory(schedulerStories[0]!.id, "2026-12-30")).status, "published");
  assert.equal(
    (await manager.publishDailyEditorialStory(story.id, "2026-12-30")).remoteIds.instagram,
    "fixture-story-slot-2",
  );
  assert.equal(publications, 1);

  const concurrentStories = await Promise.all(
    ["San Juan", "La Plata"].map((city, index) =>
      manager.prepareEditorialStoryDraft(template, {
        title: `Festival suma fecha en ${city}`,
        summary: `La programación confirmó una segunda jornada en ${city}.`,
        headline: `Nueva fecha en ${city}`,
        body: `La programación confirmó una segunda jornada en ${city} · Fuente: Prensa`,
        instagramCopy: `El festival confirmó una segunda jornada en ${city}.`,
        source: `https://press.example/festival-${index}`,
        sourceLabel: "Prensa",
        tags: ["música", city],
        idempotencyKey: `afterstage-story-20261230-${city.toLowerCase().replaceAll(" ", "-")}-v1`,
      }),
    ),
  );
  await Promise.all(
    concurrentStories.map((candidate) =>
      manager.admitExistingDraftToEditorialReview({
        id: candidate.id,
        day: "2026-12-30",
        dayType: "normal",
        expectedUpdatedAt: candidate.updatedAt,
      }),
    ),
  );
  const concurrentReviews = await Promise.all(
    concurrentStories.map(async (candidate, index) => {
      const revision = publicationRevisionFor(candidate);
      assert.ok(revision);
      try {
        return await manager.reviewDailyEditorialCandidate({
          id: candidate.id,
          expectedRevision: revision,
          decision: "accepted",
          reason: "Fuente y pertinencia verificadas para la audiencia.",
          reviewerId: "dot-reviewer",
          idempotencyKey: `review:story:concurrent:${index}`,
        });
      } catch (error) {
        assert.ok(error instanceof EditorialReviewError && error.reason === "conflict");
        return undefined;
      }
    }),
  );
  assert.equal(concurrentReviews.filter(Boolean).length, 2);
  assert.equal(publications, 1);
});

test("solo crea teaser story con carrusel diario confirmado por Meta y usa CTA de perfil sin simular sticker", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-feed-story-teaser-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    { publish: async () => ({ instagram: "fixture" }) } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical-historia");
  assert.ok(template);
  assert.equal(await manager.prepareDailyFeedTeaserStory(template, "2026-12-30"), undefined);
  const feed = await manager.create({
    type: "carousel",
    title: "Festival anuncia su grilla completa",
    summary: "La grilla reúne artistas de cinco géneros y la venta general abre el viernes.",
    body: "Grilla completa del festival.",
    channels: ["instagram"],
    idempotencyKey: "weekly-news:2026-12-30",
  });
  await manager.store.update(feed.id, {
    status: "published",
    publishedAt: "2026-12-30T13:00:00.000Z",
    remoteIds: { instagram: "feed-carousel-remote" },
    publishedMediaId: "feed-carousel-remote",
    socialSlides: [{ text: "Grilla" }, { text: "Venta" }] as any,
  });
  const teaser = await manager.prepareDailyFeedTeaserStory(template, "2026-12-30");
  assert.ok(teaser);
  assert.equal(teaser.idempotencyKey, "daily-news-story:2026-12-30:teaser");
  assert.match(teaser.body, /Carrusel completo en el perfil/i);
  assert.doesNotMatch(JSON.stringify(teaser.socialTemplateData), /sticker|https?:/i);
  assert.equal(await manager.prepareDailyFeedTeaserStory(template, "2026-12-30"), undefined);

  const reviewedLaneFeed = await manager.create({
    type: "carousel",
    title: "Festival revela artistas y venta",
    summary: "La grilla incluye artistas de distintos géneros.",
    body: "Publicación sintética para verificar el lane revisado.",
    channels: ["instagram"],
    idempotencyKey: "fixture-created-review-lane-feed",
  });
  await manager.store.update(reviewedLaneFeed.id, {
    status: "published",
    publishedAt: "2026-12-31T13:00:00.000Z",
    remoteIds: { instagram: "fixture-reviewed-lane-meta-id" },
    publishedMediaId: "fixture-reviewed-lane-meta-id",
    editorialLaneKey: `weekly-news:2026-12-31:feed-review-${"a".repeat(12)}`,
    socialSlides: [{ text: "Grilla" }, { text: "Venta" }] as any,
  } as any);
  const reviewedLaneTeaser = await manager.prepareDailyFeedTeaserStory(template, "2026-12-31");
  assert.ok(reviewedLaneTeaser);
  assert.equal(reviewedLaneTeaser.idempotencyKey, "daily-news-story:2026-12-31:teaser");
  assert.match(reviewedLaneTeaser.body, /Carrusel completo en el perfil/i);
  assert.equal(await manager.prepareDailyFeedTeaserStory(template, "2026-12-31"), undefined);
});

test("las historias con clave de creación propia conviven con feed publicado y comparten el cupo máximo de tres stories", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-story-with-published-feed-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const oldFlag = process.env.EDITORIAL_AI_REVIEW_ENABLED;
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "true";
  context.after(() => {
    if (oldFlag === undefined) delete process.env.EDITORIAL_AI_REVIEW_ENABLED;
    else process.env.EDITORIAL_AI_REVIEW_ENABLED = oldFlag;
  });
  let publications = 0;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async (item: { id: string }) => {
        publications += 1;
        return { instagram: `fixture-story-remote-${item.id}` };
      },
    } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const day = "2026-12-30";
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical-historia");
  assert.ok(template);
  const feed = await manager.create({
    type: "carousel",
    title: "Festival publica su programación completa",
    summary: "La programación incluye cuatro escenarios y entradas disponibles desde el viernes.",
    body: "La grilla completa se publicó hoy.",
    channels: ["instagram"],
    idempotencyKey: `weekly-news:${day}:feed-0915`,
  });
  await manager.store.update(feed.id, {
    status: "published",
    publishedAt: `${day}T13:00:00.000Z`,
    remoteIds: { instagram: "fixture-published-feed" },
    publishedMediaId: "fixture-published-feed",
  });

  const stories = await Promise.all(
    [
      { city: "Córdoba", artist: "Banda Prisma", detail: "presentará su nuevo disco en una fecha adicional" },
      { city: "Rosario", artist: "Luna Roja", detail: "confirmó un concierto propio para marzo" },
      { city: "Mendoza", artist: "Trío Sur", detail: "sumó una parada a su gira de otoño" },
      { city: "Salta", artist: "Río Claro", detail: "anunció una fecha nueva para abril" },
    ].map(({ city, artist, detail }, index) =>
      manager.prepareEditorialStoryDraft(template, {
        title: `${artist} ${detail} en ${city}`,
        summary: `${artist} ${detail}. La presentación será el ${12 + index} de marzo.`,
        headline: `${artist} llega a ${city}`,
        body: `${artist} ${detail}. La presentación será el ${12 + index} de marzo · Fuente: Prensa`,
        instagramCopy: `${artist} ${detail} en ${city}.`,
        source: `https://press.example/fecha-${city.toLowerCase()}`,
        sourceLabel: "Prensa",
        tags: ["música", city],
        idempotencyKey: `afterstage-story-${day.replaceAll("-", "")}-${city.toLowerCase()}-v1`,
      }),
    ),
  );
  const admittedStories = await Promise.all(
    stories.map((story) =>
      manager.admitExistingDraftToEditorialReview({
        id: story.id,
        day,
        dayType: "normal",
        expectedUpdatedAt: story.updatedAt,
      }),
    ),
  );
  assert.deepEqual(admittedStories.map((story) => story.id).sort(), stories.map((story) => story.id).sort());
  assert.ok(admittedStories.every((story, index) => story.idempotencyKey === stories[index]!.idempotencyKey));

  const reviews = await Promise.all(
    admittedStories.map(async (story, index) => {
      const revision = publicationRevisionFor(story);
      assert.ok(revision);
      try {
        const accepted = await manager.reviewDailyEditorialCandidate({
          id: story.id,
          expectedRevision: revision,
          decision: "accepted",
          reason: "Fuente, actualidad, foto y copy verificados para la audiencia.",
          reviewerId: "synthetic-dot",
          idempotencyKey: `review:published-feed-story:${index}`,
        });
        assert.equal(accepted.editorialAiReview?.revision, revision);
        assert.equal(instagramPhotoRightsReadiness(accepted).ready, true);
        return accepted;
      } catch (error) {
        assert.ok(error instanceof EditorialReviewError && error.reason === "conflict");
        return undefined;
      }
    }),
  );
  const acceptedStories = reviews.filter((story) => story !== undefined);
  assert.equal(acceptedStories.length, 3);
  assert.equal(publications, 0);

  const schedulerStories = (await manager.dailyEditorialReviewCandidates(day))
    .filter((story) => story.type === "story" && story.status !== "published")
    .slice(0, 3);
  assert.equal(schedulerStories.length, 3);
  for (const story of schedulerStories) await manager.publishDailyEditorialStory(story.id, day);
  assert.equal(publications, 3);
  for (const story of schedulerStories) {
    const published = await manager.required(story.id);
    assert.equal(published.status, "published");
    assert.equal(published.remoteIds.instagram, `fixture-story-remote-${story.id}`);
  }
  await manager.publishDailyEditorialStory(schedulerStories[0]!.id, day);
  assert.equal(publications, 3);
});

test("la historia automática integra foto documental pertinente, crédito y procedencia en el arte publicado", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-story-photo-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const photo = await sharp({ create: { width: 640, height: 960, channels: 3, background: "#654321" } })
    .jpeg()
    .toBuffer();
  const visualRights = {
    sourceUrl: "https://press.example/festival.jpg",
    creator: "Foto de prensa de prueba",
    license: "Permiso escrito para difusión",
    licenseVersion: "2026-12",
    licenseUrl: "https://press.example/terms",
    termsUrl: "https://press.example/terms",
    permissionType: "written_permission" as const,
    evidenceUrl: "https://press.example/festival",
    evidenceCheckedAt: new Date().toISOString(),
    allowedUses: ["instagram" as const],
    subjectContext: "Festival de prueba y escenario principal",
    contextType: "event_current" as const,
    documentaryPhotograph: true,
    review: { status: "pending" as const },
  };
  let rendererSawPhotoCredit = false;
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    { publish: async () => assert.fail("No debe publicar en esta prueba") } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
    {
      render: async (_template: unknown, title: string, slides: Array<{ image: { credit: string } }>) => {
        rendererSawPhotoCredit = slides[0]?.image.credit === "Foto de prensa de prueba";
        return [{ buffer: photo, altText: title, credit: slides[0]?.image.credit ?? "" }];
      },
    } as any,
    undefined,
  );
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = await templates.findBySlug("noticia-musical-historia");
  assert.ok(template);
  const story = await manager.prepareEditorialStoryDraft(template, {
    title: "Festival anuncia su grilla",
    summary: "La grilla incorpora bandas de varias provincias.",
    headline: "El festival confirma su grilla",
    body: "La grilla incorpora bandas de varias provincias · Fuente: Prensa",
    instagramCopy: "El festival anunció su grilla completa.",
    source: "https://press.example/festival",
    sourceLabel: "Prensa",
    tags: ["música", "festivals"],
    idempotencyKey: "daily-news-story:2026-12-30:slot-1",
    photo: {
      buffer: photo,
      sourcePageUrl: "https://press.example/festival",
      imageUrl: "https://press.example/festival.jpg",
      altText: "Escenario del festival de este año.",
      credit: "Foto de prensa de prueba",
      photoRights: visualRights,
    },
    editorialMetadata: { pillar: "cobertura", topic: "grilla del festival", dayType: "normal" },
  });
  assert.equal(rendererSawPhotoCredit, true);
  assert.equal(story.assets[0]?.photoRights?.sourceUrl, visualRights.sourceUrl);
  assert.equal(story.assets[0]?.credit, "Foto de prensa de prueba");
  assert.equal(story.editorialMetadata?.pillar, "cobertura");
});

test("el respaldo diario sin imagen original no llega a publicación", async () => {
  const item = {
    id: "text-only",
    type: "carousel",
    status: "draft",
    channels: ["instagram"],
    assets: [{ mediaType: "image", url: "https://afterstage.test/card.jpg" }],
    socialSlides: [],
    visualSource: "brand_graphic",
    socialRenderedAt: new Date().toISOString(),
    idempotencyKey: "weekly-news:2026-12-20",
    instagramCopy: "Texto de prueba",
    title: "Agenda",
    tags: [],
    remoteIds: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as any;
  assert.equal(hasVerifiedDailyOriginalVisual(item), false);
});

test("enrola el mismo borrador en revisión IA con preview in-place, rights IA auditable y lanes normal/extra", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-existing-draft-review-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previousFlag = process.env.EDITORIAL_AI_REVIEW_ENABLED;
  process.env.EDITORIAL_AI_REVIEW_ENABLED = "true";
  context.after(() => {
    if (previousFlag === undefined) delete process.env.EDITORIAL_AI_REVIEW_ENABLED;
    else process.env.EDITORIAL_AI_REVIEW_ENABLED = previousFlag;
  });
  let publishCalls = 0;
  const image = await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#111114" } })
    .png()
    .toBuffer();
  const template: SocialTemplate = {
    id: "fixture-photo-post",
    slug: "fixture-photo-post",
    name: "Post fixture",
    description: "Plantilla sintética de prueba",
    editorialSection: "news",
    outputType: "post",
    channels: ["instagram"],
    status: "published",
    schemaVersion: 1,
    templateVersion: 1,
    visualStyle: {
      id: "fixture-photo-overlay",
      name: "Foto oscura",
      description: "Foto con overlay",
      layout: "photo-overlay",
      coverEyebrow: "AFTERSTAGE",
      palette: { background: "#111114", foreground: "#ffffff", accent: "#7b35ff", overlay: "#080808" },
    },
    guidanceVersion: 1,
    editorialGuidance: {
      purpose: "Informar",
      angle: "Noticia",
      verify: [],
      slidePlan: [],
      caption: "",
      voice: "",
      avoid: [],
    },
    canvas: { width: 1080, height: 1350 },
    fields: [
      { key: "headline", label: "Título", required: true, maxLength: 120 },
      { key: "body", label: "Contexto", required: true, maxLength: 160 },
    ],
    slides: [
      { eyebrow: "NOVEDAD", titleField: "headline", bodyField: "body", accent: "#7b35ff", background: "#111114" },
    ],
  };
  const manager = new ContentManager(
    new ContentStore(directory),
    {} as AiWriter,
    {
      publish: async () => {
        publishCalls += 1;
        return { instagram: "fixture-meta-id" };
      },
    } as unknown as MetaPublisher,
    new MediaAssetStore(directory, "https://afterstage.test"),
    undefined,
    undefined,
    { render: async () => [{ buffer: image, altText: "Banda Aurora en vivo" }] } as any,
  );
  const makeDraft = async (name: string) =>
    manager.create({
      type: "article",
      title: `${name} anuncia nueva música`,
      summary: `${name} prepara un lanzamiento musical.`,
      body: `${name} anunció novedades sobre su próximo disco.`,
      instagramCopy: `${name} confirmó un lanzamiento musical.`,
      source: "https://press.example.test/noticia",
      tags: [name, "lanzamiento musical"],
      channels: ["instagram"],
      assets: [
        {
          id: `source-${name}`,
          url: "https://afterstage.test/source-photo.jpg",
          mediaType: "image",
          altText: `${name} durante un show en vivo; imagen de archivo.`,
          credit: "Foto Fixture",
          photoRights: {
            sourceUrl: "https://commons.example.test/file",
            creator: "Foto Fixture",
            license: "CC0",
            licenseVersion: "1.0",
            licenseUrl: "https://commons.example.test/license",
            termsUrl: "https://commons.example.test/license",
            permissionType: "license_terms",
            evidenceUrl: "https://commons.example.test/file",
            evidenceCheckedAt: new Date().toISOString(),
            allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"],
            subjectContext: `${name} show en vivo`,
            contextType: "artist_or_subject",
            documentaryPhotograph: true,
          },
        },
      ],
    });
  const reviewRights = async (id: string, subject: string) => {
    const before = await manager.required(id);
    return manager.reviewInstagramPhotoAsAi({
      publicationId: id,
      slideNumber: 1,
      reviewerId: "fixture-dot",
      decision: "approved",
      relevanceNotes: `La foto muestra a ${subject} durante un show en vivo y la licencia CC0 permite estos usos.`,
      isAuthenticPhotoVerified: true,
      contextVerified: true,
      isLicenseVerified: true,
      expectedUpdatedAt: before.updatedAt,
      idempotencyKey: `rights-review:${id}`,
    });
  };

  const normalDraft = await makeDraft("Banda Aurora");
  const normalInitialCount = (await manager.store.list()).length;
  const normalPreview = await manager.prepareExistingInstagramDraft(
    normalDraft.id,
    template,
    { headline: "Banda Aurora anuncia música", body: "La banda confirmó novedades del próximo disco." },
    normalDraft.updatedAt,
  );
  assert.equal(normalPreview.id, normalDraft.id);
  assert.equal(normalPreview.status, "draft");
  assert.ok(normalPreview.socialRenderedAt);
  assert.equal((await manager.store.list()).length, normalInitialCount);
  const storyOriginal = await makeDraft("Luz Sintética");
  const storyBefore = await manager.update(storyOriginal.id, {
    type: "story",
    idempotencyKey: "daily-news-story:2030-04-07:slot-1",
  });
  const storyTemplate: SocialTemplate = {
    ...template,
    id: "fixture-photo-story",
    slug: "fixture-photo-story",
    name: "Story fixture",
    outputType: "story",
    canvas: { width: 1080, height: 1920 },
    fields: [...template.fields, { key: "source", label: "Fuente", required: true, maxLength: 150 }],
    visualStyle: { ...template.visualStyle, layout: "photo-overlay" },
  };
  const storyPreview = await manager.prepareExistingInstagramDraft(
    storyOriginal.id,
    storyTemplate,
    {
      headline: "Luz Sintética anuncia un disco",
      body: "La banda confirmó el lanzamiento.",
      source: "Prensa oficial de Luz Sintética",
    },
    storyBefore.updatedAt,
  );
  assert.equal(storyPreview.id, storyOriginal.id);
  assert.equal(storyPreview.type, "story");
  assert.equal(storyPreview.status, "draft");
  assert.equal(storyPreview.idempotencyKey, "daily-news-story:2030-04-07:slot-1");
  assert.equal(storyPreview.assets[0]?.credit, "Foto Fixture");
  assert.equal(storyPreview.socialSlides?.[0]?.source.photoRights?.sourceUrl, "https://commons.example.test/file");
  const storyReplay = await manager.prepareExistingInstagramDraft(
    storyOriginal.id,
    storyTemplate,
    {
      headline: "Luz Sintética anuncia un disco",
      body: "La banda confirmó el lanzamiento.",
      source: "Prensa oficial de Luz Sintética",
    },
    storyBefore.updatedAt,
  );
  assert.equal(storyReplay.updatedAt, storyPreview.updatedAt);
  const secondStoryPreview = await manager.prepareExistingInstagramDraft(
    storyOriginal.id,
    storyTemplate,
    {
      headline: "Luz Sintética confirma la fecha del nuevo disco",
      body: "El lanzamiento será el 7 de marzo. La banda también compartió detalles de la edición física.",
      source: "Comunicado oficial de Luz Sintética",
    },
    storyPreview.updatedAt,
  );
  assert.equal(secondStoryPreview.id, storyOriginal.id);
  assert.equal(secondStoryPreview.status, "draft");
  assert.notEqual(secondStoryPreview.updatedAt, storyPreview.updatedAt);
  assert.equal(secondStoryPreview.socialTemplateData?.source, "Comunicado oficial de Luz Sintética");
  await assert.rejects(
    () =>
      manager.prepareExistingInstagramDraft(
        storyOriginal.id,
        storyTemplate,
        { headline: "Dato obsoleto", body: "Texto de otra revisión.", source: "Fuente fixture" },
        storyBefore.updatedAt,
      ),
    (error) => error instanceof EditorialReviewError && error.reason === "stale_revision",
  );
  const storyRights = await reviewRights(storyOriginal.id, "Luz Sintética");
  const storyAdmitted = await manager.admitExistingDraftToEditorialReview({
    id: storyOriginal.id,
    day: "2030-04-07",
    dayType: "normal",
    expectedUpdatedAt: storyRights.updatedAt,
  });
  assert.equal(storyAdmitted.id, storyOriginal.id);
  const editedStory = await manager.update(storyOriginal.id, {
    title: "Luz Sintética confirma el nombre de su nuevo disco",
  });
  const rerenderedStory = await manager.prepareExistingInstagramDraft(
    storyOriginal.id,
    storyTemplate,
    {
      headline: "Luz Sintética confirma el nuevo disco",
      body: "El título fue confirmado por la banda.",
      source: "Comunicado oficial de Luz Sintética",
    },
    editedStory.updatedAt,
  );
  assert.equal(rerenderedStory.type, "story");
  assert.equal(rerenderedStory.editorialAiReview, undefined);
  const currentStoryQueue = (await manager.listDailyEditorialReviewQueue()).find(
    (entry) => entry.id === storyOriginal.id,
  );
  assert.ok(currentStoryQueue?.photoRightsReady);
  const acceptedStory = await manager.reviewDailyEditorialCandidate({
    id: storyOriginal.id,
    expectedRevision: currentStoryQueue.revision!,
    decision: "accepted",
    reason: "La foto, la fuente y el copy de fixture corresponden a la noticia.",
    reviewerId: "fixture-dot",
    idempotencyKey: "editorial-review:story-fullbleed",
  });
  assert.equal(acceptedStory.status, "approved");
  assert.equal(publishCalls, 0);
  await assert.rejects(
    () =>
      manager.prepareExistingInstagramDraft(
        storyOriginal.id,
        template,
        { headline: "feed", body: "feed" },
        storyBefore.updatedAt,
      ),
    (error) => error instanceof Error && error.message.includes("mismo formato"),
  );
  assert.equal(
    (
      await manager.prepareExistingInstagramDraft(
        normalDraft.id,
        template,
        { headline: "Banda Aurora anuncia música", body: "La banda confirmó novedades del próximo disco." },
        normalDraft.updatedAt,
      )
    ).id,
    normalDraft.id,
  );
  const rerenderInitial = await makeDraft("Festival Prisma");
  const rerenderDraft = await manager.update(rerenderInitial.id, {
    title: "Festival Prisma abre una residencia en Mendoza",
    summary: "El ciclo mensual suma una fecha íntima en el Teatro Central.",
    body: "La residencia propone conciertos acústicos con repertorio de archivo y conversaciones posteriores.",
    instagramCopy: "Festival Prisma inicia una residencia acústica mensual en Mendoza.",
    tags: ["Festival Prisma", "Mendoza", "residencia acústica"],
    source: "https://press.example.test/festival-prisma-mendoza-residencia",
  });
  const originalPhotoId = rerenderDraft.assets[0]!.id;
  const firstRendered = await manager.prepareExistingInstagramDraft(
    rerenderDraft.id,
    template,
    { headline: "Festival Prisma llega a Mendoza", body: "Una residencia acústica mensual." },
    rerenderDraft.updatedAt,
  );
  await manager.admitExistingDraftToEditorialReview({
    id: rerenderDraft.id,
    day: "2030-04-03",
    dayType: "normal",
    expectedUpdatedAt: firstRendered.updatedAt,
  });
  const firstPreviewRevision = publicationRevisionFor(firstRendered);
  assert.ok(firstPreviewRevision);
  const rejectedPreview = await manager.reviewDailyEditorialCandidate({
    id: rerenderDraft.id,
    expectedRevision: firstPreviewRevision,
    decision: "rejected",
    reason: "La foto de archivo no corresponde a la noticia actual.",
    reviewerId: "fixture-dot",
    idempotencyKey: "editorial-review:reject-preview-one",
  });
  assert.equal(rejectedPreview.editorialAiReview?.decision, "rejected");
  const editedDraft = await manager.update(rerenderDraft.id, {
    title: "Festival Prisma revisita su primer concierto de Mendoza",
    summary: "El ciclo recuerda la presentación que dio origen a la residencia.",
    body: "El equipo de Festival Prisma comparte el registro de su primera noche en el Teatro Central.",
    instagramCopy: "Un repaso por el concierto inaugural de Festival Prisma en Mendoza.",
  });
  const rerendered = await manager.prepareExistingInstagramDraft(
    rerenderDraft.id,
    template,
    { headline: "Festival Prisma recuerda su primera fecha", body: "Un repaso por la presentación inaugural." },
    editedDraft.updatedAt,
  );
  assert.equal(rerendered.id, rerenderDraft.id);
  assert.equal(rerendered.status, "draft");
  assert.equal(rerendered.editorialAiReview, undefined);
  assert.equal(rerendered.socialSlides?.[0]?.source.id, originalPhotoId);
  assert.notEqual(publicationRevisionFor(rerendered), firstPreviewRevision);
  assert.equal((await manager.store.list()).length, normalInitialCount + 2);
  const rerenderRevision = publicationRevisionFor(rerendered)!;
  const currentQueueAfterRerender = (await manager.listDailyEditorialReviewQueue()).find(
    (entry) => entry.id === rerenderDraft.id,
  );
  assert.ok(currentQueueAfterRerender);
  assert.equal(currentQueueAfterRerender.revision, rerenderRevision);
  const replayedRerender = await manager.prepareExistingInstagramDraft(
    rerenderDraft.id,
    template,
    { headline: "Festival Prisma recuerda su primera fecha", body: "Un repaso por la presentación inaugural." },
    editedDraft.updatedAt,
  );
  assert.equal(replayedRerender.updatedAt, rerendered.updatedAt);
  await assert.rejects(
    () =>
      manager.prepareExistingInstagramDraft(
        rerenderDraft.id,
        template,
        { headline: "Contenido diferente", body: "Otra decisión para la misma clave." },
        editedDraft.updatedAt,
      ),
    (error) => error instanceof EditorialReviewError && error.reason === "stale_revision",
  );
  await assert.rejects(
    () =>
      manager.prepareExistingInstagramDraft(
        rerenderDraft.id,
        template,
        { headline: "Festival Prisma recuerda su primera fecha", body: "Un repaso por la presentación inaugural." },
        normalDraft.updatedAt,
      ),
    (error) => error instanceof EditorialReviewError && error.reason === "stale_revision",
  );
  await reviewRights(rerenderDraft.id, "Festival Prisma");
  const rightsCurrentRevision = publicationRevisionFor(await manager.required(rerenderDraft.id))!;
  const acceptedRerender = await manager.reviewDailyEditorialCandidate({
    id: rerenderDraft.id,
    expectedRevision: rightsCurrentRevision,
    decision: "accepted",
    reason: "La foto y el texto corresponden al contexto retrospectivo.",
    reviewerId: "fixture-dot",
    idempotencyKey: "editorial-review:accept-preview-two",
  });
  assert.equal(acceptedRerender.status, "approved");
  assert.equal(acceptedRerender.editorialAiReview?.revision, rightsCurrentRevision);
  assert.equal(publishCalls, 0);
  const admittedNormal = await manager.admitExistingDraftToEditorialReview({
    id: normalDraft.id,
    day: "2030-04-01",
    dayType: "normal",
    expectedUpdatedAt: normalPreview.updatedAt,
  });
  assert.equal(admittedNormal.id, normalDraft.id);
  assert.equal(admittedNormal.status, "draft");
  assert.equal(
    (
      await manager.admitExistingDraftToEditorialReview({
        id: normalDraft.id,
        day: "2030-04-01",
        dayType: "normal",
        expectedUpdatedAt: admittedNormal.updatedAt,
      })
    ).id,
    normalDraft.id,
  );
  const pendingQueue = await manager.listDailyEditorialReviewQueue();
  const pendingEntry = pendingQueue.find((entry) => entry.id === normalDraft.id);
  assert.ok(pendingEntry);
  assert.equal(pendingEntry.photoRightsReady, false);
  assert.ok(pendingEntry.sourceSlides?.[0]?.source.photoRights);
  await assert.rejects(
    () =>
      manager.reviewDailyEditorialCandidate({
        id: normalDraft.id,
        expectedRevision: pendingEntry.revision!,
        decision: "accepted",
        reason: "Contenido y visual parecen correctos para publicar.",
        reviewerId: "fixture-dot",
        idempotencyKey: "editorial-review:pending-rights",
      }),
    (error) => error instanceof EditorialReviewError && error.reason === "photo_rights_pending",
  );
  const rightsReviewed = await reviewRights(normalDraft.id, "Banda Aurora");
  assert.equal(rightsReviewed.status, "draft");
  const keyedInitial = await makeDraft("Río Sintético");
  const keyedDraft = await manager.update(keyedInitial.id, { idempotencyKey: "fixture-existing-create-key" });
  await manager.prepareExistingInstagramDraft(
    keyedInitial.id,
    template,
    { headline: "Río Sintético publica un disco", body: "Una noticia de fixture con foto verificada." },
    keyedDraft.updatedAt,
  );
  const keyedRightsReady = await reviewRights(keyedInitial.id, "Río Sintético");
  const keyedAdmitted = await manager.admitExistingDraftToEditorialReview({
    id: keyedInitial.id,
    day: "2030-04-04",
    dayType: "normal",
    expectedUpdatedAt: keyedRightsReady.updatedAt,
  });
  const keyedHash = createHash("sha256").update(keyedInitial.id).digest("hex").slice(0, 12);
  assert.equal(keyedAdmitted.idempotencyKey, "fixture-existing-create-key");
  assert.equal(keyedAdmitted.editorialLaneKey, "weekly-news:2030-04-04:feed-review-" + keyedHash);
  assert.equal((await manager.store.findByIdempotencyKey("fixture-existing-create-key"))?.id, keyedInitial.id);
  assert.ok((await manager.listDailyEditorialReviewQueue()).some((entry) => entry.id === keyedInitial.id));
  const legacyKeyDraftInitial = await makeDraft("Legado de fixture");
  const legacyKeyDraft = await manager.update(legacyKeyDraftInitial.id, {
    idempotencyKey: "weekly-news:2030-04-05",
  });
  await assert.rejects(
    () =>
      manager.admitExistingDraftToEditorialReview({
        id: legacyKeyDraft.id,
        day: "2030-04-06",
        dayType: "normal",
        expectedUpdatedAt: legacyKeyDraft.updatedAt,
      }),
    (error) => error instanceof EditorialReviewError && error.reason === "conflict",
  );
  assert.equal(
    (
      await manager.admitExistingDraftToEditorialReview({
        id: keyedInitial.id,
        day: "2030-04-04",
        dayType: "normal",
        expectedUpdatedAt: keyedRightsReady.updatedAt,
      })
    ).id,
    keyedInitial.id,
  );

  assert.equal(rightsReviewed.socialSlides?.[0]?.source.photoRights?.review.reviewerKind, "ai");
  assert.match(rightsReviewed.socialSlides?.[0]?.source.photoRights?.review.reviewedBy ?? "", /^ai:/);
  const normalQueue = (await manager.listDailyEditorialReviewQueue()).find((entry) => entry.id === normalDraft.id);
  assert.ok(normalQueue?.photoRightsReady);
  const acceptedNormal = await manager.reviewDailyEditorialCandidate({
    id: normalDraft.id,
    expectedRevision: normalQueue.revision!,
    decision: "accepted",
    reason: "Fuentes, hechos, visual, procedencia y formato cumplen los controles.",
    reviewerId: "fixture-dot",
    idempotencyKey: "editorial-review:normal",
  });
  assert.equal(acceptedNormal.id, normalDraft.id);
  assert.equal(acceptedNormal.status, "approved");
  assert.ok((await manager.dailyEditorialReviewCandidates("2030-04-01")).some((item) => item.id === normalDraft.id));

  const extraDraftInitial = await makeDraft("Festival Prisma");
  const extraDraft = await manager.update(extraDraftInitial.id, {
    title: "Festival Prisma suma una fecha en Rosario",
    summary: "El encuentro se realizará en el Anfiteatro Municipal el 20 de mayo.",
    body: "Festival Prisma anunció una fecha especial en Rosario con artistas de la escena electrónica local.",
    instagramCopy: "Festival Prisma suma Rosario a su recorrido de mayo.",
    tags: ["Festival Prisma", "Rosario", "agenda"],
    source: "https://press.example.test/festival-prisma-rosario",
  });
  const extraPreview = await manager.prepareExistingInstagramDraft(
    extraDraft.id,
    template,
    { headline: "Festival Prisma llega a Rosario", body: "La fecha será el 20 de mayo." },
    extraDraft.updatedAt,
  );
  const extraAdmitted = await manager.admitExistingDraftToEditorialReview({
    id: extraDraft.id,
    day: "2030-04-02",
    dayType: "extra",
    expectedUpdatedAt: extraPreview.updatedAt,
  });
  assert.equal(extraAdmitted.status, "draft");
  const extraRights = await reviewRights(extraDraft.id, "Festival Prisma");
  const extraQueue = (await manager.listDailyEditorialReviewQueue()).find((entry) => entry.id === extraDraft.id);
  assert.ok(extraQueue?.photoRightsReady);
  await manager.reviewDailyEditorialCandidate({
    id: extraDraft.id,
    expectedRevision: extraQueue.revision!,
    decision: "accepted",
    reason: "Novedad distinta con fuentes, visual, licencia y formato verificados.",
    reviewerId: "fixture-dot",
    idempotencyKey: "editorial-review:extra",
  });
  assert.equal(
    (await manager.dailyEditorialReviewCandidates("2030-04-02")).some((item) => item.id === extraDraft.id),
    false,
  );
  const scheduledExtra = await manager.scheduleInstagramEditorialExtra(
    extraDraft.id,
    "2030-04-02T23:00:00.000Z",
    "Novedad de alto valor distinta al feed principal del día.",
  );
  assert.equal(scheduledExtra.id, extraDraft.id);
  assert.equal(scheduledExtra.status, "scheduled");
  assert.equal(extraRights.status, "draft");
  assert.equal(publishCalls, 0);
});
