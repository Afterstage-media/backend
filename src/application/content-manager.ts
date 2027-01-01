import sharp from "sharp";
import { argentinaFeedDay, isInstagramFeed, regularFeedOccupant } from "../domain/content/instagram-daily-quota.js";
import { isPreparationOnlyStory } from "./editorial-reserve.js";
import { analyzeInstagramGrowth, instagramObservationPriority } from "./instagram-growth.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { AiWriter, type GenerationKind } from "../infrastructure/integrations/ai.js";
import { InstagramMediaValidationError, MetaPublisher } from "../infrastructure/integrations/meta.js";
import { ContentStore, type ContentRepository } from "../infrastructure/persistence/content-store.js";
import {
  contentInputSchema,
  agentNoteInputSchema,
  imageInputSchema,
  photoRightsSchema,
  type AgentNoteInput,
  type ContentInput,
  type ContentItem,
  type ContentPatch,
  type ContentStatus,
  slugify,
} from "../domain/content/types.js";
import { parsePatch } from "../domain/parse-patch.js";
import { idempotencyKeySchema } from "../domain/idempotency.js";
import { assertTransition } from "../domain/content/workflow.js";
import { detectDuplicates, type DuplicateMatch } from "../domain/content/duplicate-detector.js";
import { MediaAssetStore } from "../infrastructure/persistence/media-assets.js";
import { InstagramCarouselRenderer } from "../infrastructure/integrations/instagram-carousel-renderer.js";
import {
  correctedCarouselImageSchema,
  instagramCarouselInputSchema,
  instagramCarouselUpdateSchema,
  instagramSocialPublicationInputSchema,
  instagramSocialPublicationUpdateSchema,
  type CarouselImageInput,
  type InstagramCarouselInput,
  type InstagramSocialPublicationInput,
  type InstagramSocialPublicationUpdate,
  type InstagramCarouselUpdate,
} from "../domain/content/social-carousel.js";
import type { SocialTemplate } from "../domain/content/social-template.js";
import type { EditorialPressImage } from "../infrastructure/integrations/editorial-press-image.js";
import { MediaAssetService } from "../infrastructure/integrations/media-storage.js";
import { SocialTemplateRenderer } from "../infrastructure/integrations/social-template-renderer.js";
import { OpenverseClient } from "../infrastructure/integrations/openverse.js";
import { publicationRevisionFor } from "../domain/content/publication-events.js";

export class InstagramDailyQuotaError extends Error {
  constructor() {
    super("El cupo regular de Instagram de hoy ya está ocupado. Un extra requiere autorización explícita y motivo.");
    this.name = "InstagramDailyQuotaError";
  }
}

export class DuplicateContentError extends Error {
  constructor(readonly matches: DuplicateMatch[]) {
    super(`Contenido duplicado detectado: ${matches.map((match) => match.item.id).join(", ")}`);
    this.name = "DuplicateContentError";
  }
}

export class ContentIdempotentOperationError extends Error {
  constructor(readonly reason: "pending" | "conflict") {
    super(
      reason === "pending"
        ? "La publicación con esta clave sigue pendiente de confirmación. Revisá su estado antes de volver a enviarla."
        : "La clave de idempotencia ya se usó con otros datos.",
    );
    this.name = "ContentIdempotentOperationError";
  }
}

export class EditorialReviewError extends Error {
  constructor(readonly reason: "disabled" | "stale_revision" | "conflict" | "not_reviewable" | "photo_rights_pending") {
    super(
      reason === "disabled"
        ? "La revisión editorial automatizada está desactivada"
        : reason === "stale_revision"
          ? "La pieza cambió desde la revisión; consultá la cola y evaluá su versión actual"
          : reason === "conflict"
            ? "La clave de revisión ya se usó con otra decisión"
            : reason === "photo_rights_pending"
              ? "La foto necesita un dictamen de derechos y pertinencia antes de aceptar la revisión editorial"
              : "La pieza no es un candidato editorial diario revisable",
    );
    this.name = "EditorialReviewError";
  }
}

const instagramScheduleNoticeMs = 60 * 60 * 1000;
const legacyRenderedStoryMediaError = "Instagram requiere al menos una imagen con URL pública";

/** Read-only normal-flow photo-rights preflight; does not authorize publishing. */
export function instagramPhotoRightsReadiness(item: ContentItem) {
  const applicable = item.channels.includes("instagram") && item.visualSource !== "brand_graphic";
  const sources = applicable ? (item.socialSlides?.map((slide) => slide.source) ?? item.assets) : [];
  const assets = sources.map((asset, index) => ({
    slide: index + 1,
    assetId: asset.id,
    status: asset.photoRights?.review.status ?? ("missing" as const),
  }));
  return { applicable, ready: assets.every(({ status }) => status === "approved"), assets };
}

const isHttpsUrl = (value: string | undefined) => {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
};

/** True only for a daily feed item with at least one original image linked to its source evidence. */
export function hasVerifiedDailyOriginalVisual(item: ContentItem) {
  const originals = item.socialSlides?.map((slide) => slide.source) ?? [];
  return (
    item.visualSource === "photograph" &&
    item.assets.length > 0 &&
    item.assets.every((asset) => asset.mediaType === "image" && isHttpsUrl(asset.url)) &&
    originals.length > 0 &&
    originals.every(
      (asset) =>
        asset.mediaType === "image" &&
        isHttpsUrl(asset.url) &&
        Boolean(asset.altText.trim()) &&
        Boolean(asset.credit.trim()) &&
        isHttpsUrl(asset.photoRights?.sourceUrl) &&
        isHttpsUrl(asset.photoRights?.evidenceUrl),
    )
  );
}

export class InstagramPublicationGuardError extends Error {
  constructor(readonly outcome: "in_progress" | "already_published" | "uncertain") {
    const messages = {
      in_progress: "La publicación de Instagram está en curso. Esperá su resultado antes de volver a intentar.",
      already_published: "Instagram ya publicó esta nota. No se volverá a enviar desde el flujo normal.",
      uncertain: "El resultado de Instagram es incierto. Revisá la cuenta antes de intentar otra publicación.",
    };
    super(messages[outcome]);
    this.name = "InstagramPublicationGuardError";
  }
}

const markPhotoRightsPending = (asset: ContentItem["assets"][number]) =>
  asset.photoRights
    ? { ...asset, photoRights: { ...asset.photoRights, review: { status: "pending" as const } } }
    : asset;

const isNativeEditorialKey = (value: string | undefined) =>
  /^(?:weekly-news:\d{4}-\d{2}-\d{2}(?::[a-z0-9-]+)?|editorial-extra:\d{4}-\d{2}-\d{2}:feed-[a-f0-9]{12})$/.test(
    value ?? "",
  );

const editorialLaneKeyFor = (item: ContentItem) => item.editorialLaneKey ?? item.idempotencyKey;

const instagramDraftSourceFingerprint = (item: ContentItem) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        title: item.title,
        summary: item.summary,
        body: item.body,
        instagramCopy: item.instagramCopy,
        tags: item.tags,
        source: item.source,
      }),
    )
    .digest("hex");

export class ContentManager {
  private readonly openverse = new OpenverseClient();
  constructor(
    readonly store: ContentRepository = new ContentStore(),
    private readonly ai = new AiWriter(),
    private readonly publisher = new MetaPublisher(),
    private readonly media = new MediaAssetStore(),
    private readonly carouselRenderer = new InstagramCarouselRenderer(),
    private readonly mediaStorage?: MediaAssetService,
    private readonly templateRenderer = new SocialTemplateRenderer(),
  ) {}

  private async persistCarouselImages(
    contentId: string,
    images: Array<{
      buffer: Buffer;
      altText: string;
      credit: string;
      photoRights?: EditorialPressImage["photoRights"];
    }>,
    format: "png" | "jpeg" = "png",
  ) {
    const imageMimeType: "image/png" | "image/jpeg" = format === "jpeg" ? "image/jpeg" : "image/png";
    const extension = format === "jpeg" ? "jpg" : "png";
    if (this.mediaStorage?.configured) {
      const grants = await this.mediaStorage.createUploadGrants(
        contentId,
        images.map((image, index) => ({
          name: `afterstage-carrusel-${index + 1}.${extension}`,
          contentType: imageMimeType,
          size: image.buffer.length,
        })),
      );
      const assets: ContentItem["assets"] = [];
      try {
        for (const [index, grant] of grants.entries()) {
          const uploaded = await fetch(grant.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": imageMimeType },
            body: new Uint8Array(images[index]!.buffer),
            signal: AbortSignal.timeout(20_000),
          });
          if (!uploaded.ok) throw new Error("No se pudo guardar una lámina en el almacenamiento de medios");
          assets.push({
            ...(await this.mediaStorage.completeUpload(grant.assetId)),
            localPath: "",
            altText: images[index]!.altText,
            credit: images[index]!.credit,
            ...(images[index]!.photoRights ? { photoRights: images[index]!.photoRights } : {}),
          });
        }
        return assets;
      } catch (error) {
        await Promise.all(grants.map((grant) => this.mediaStorage!.removeAsset(grant.assetId).catch(() => undefined)));
        throw error;
      }
    }

    return this.media.createImages(
      images.map((image, index) => ({
        base64: image.buffer.toString("base64"),
        mimeType: imageMimeType,
        filename: `afterstage-carrusel-${index + 1}.${extension}`,
        altText: image.altText,
        credit: image.credit,
        ...(image.photoRights ? { photoRights: image.photoRights } : {}),
      })),
    );
  }

  private async persistCarouselSources(
    contentId: string,
    slides: readonly { image: CarouselImageInput; text: string }[],
  ): Promise<NonNullable<ContentItem["socialSlides"]>> {
    if (!slides.length) return [];
    const originals = slides.map(({ image }) => {
      const raw = image.base64.trim();
      const dataUrl = raw.match(/^data:([^;,]+);base64,(.*)$/is);
      const base64 = (dataUrl?.[2] ?? raw).replace(/\s/g, "");
      const mimeType = image.mimeType ?? dataUrl?.[1] ?? "image/jpeg";
      return {
        base64,
        mimeType: mimeType as "image/jpeg" | "image/png" | "image/webp",
        filename: image.filename,
        altText: image.altText,
        credit: image.credit,
        photoRights: image.photoRights ? photoRightsSchema.parse(image.photoRights) : undefined,
      };
    });
    let sources: ContentItem["assets"];
    if (this.mediaStorage?.configured) {
      const grants = await this.mediaStorage.createUploadGrants(
        contentId,
        originals.map((image, index) => ({
          name: image.filename || `fuente-carrusel-${index + 1}.${image.mimeType.split("/")[1]}`,
          contentType: image.mimeType,
          size: Buffer.from(image.base64, "base64").length,
        })),
      );
      sources = [];
      try {
        for (const [index, grant] of grants.entries()) {
          const image = originals[index]!;
          const response = await fetch(grant.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": image.mimeType },
            body: new Uint8Array(Buffer.from(image.base64, "base64")),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error("No se pudo guardar una imagen fuente del carrusel");
          sources.push({
            ...(await this.mediaStorage.completeUpload(grant.assetId)),
            localPath: "",
            altText: image.altText,
            credit: image.credit,
            photoRights: image.photoRights ? photoRightsSchema.parse(image.photoRights) : undefined,
          });
        }
      } catch (error) {
        await Promise.all(grants.map((grant) => this.mediaStorage!.removeAsset(grant.assetId).catch(() => undefined)));
        throw error;
      }
    } else {
      sources = await this.media.createImages(originals);
      sources = sources.map((source, index) => ({
        ...source,
        photoRights: originals[index]?.photoRights ? photoRightsSchema.parse(originals[index]!.photoRights) : undefined,
      }));
    }
    return slides.map((slide, index) => ({ text: slide.text, source: sources[index]! }));
  }

  private async readCarouselSource(source: ContentItem["assets"][number]): Promise<CarouselImageInput> {
    const mediaBase =
      process.env.MEDIA_PUBLIC_BASE_URL ??
      process.env.PUBLIC_MEDIA_BASE_URL ??
      process.env.PUBLIC_BASE_URL ??
      process.env.CLOUDFLARE_TUNNEL_URL;
    if (!mediaBase) throw new Error("No se pudo localizar la imagen fuente del carrusel");
    const expectedOrigin = new URL(mediaBase).origin;
    const sourceUrl = new URL(source.url);
    if (sourceUrl.origin !== expectedOrigin)
      throw new Error("La imagen fuente no pertenece al almacenamiento de Afterstage");
    const response = await fetch(sourceUrl, { redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error("No se pudo recuperar una imagen fuente del borrador");
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!(mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/webp")) {
      throw new Error("El tipo de una imagen fuente guardada no es compatible");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 2.5 * 1024 * 1024)
      throw new Error("Una imagen fuente del borrador supera 2,5 MiB");
    return {
      base64: bytes.toString("base64"),
      mimeType,
      filename: path.basename(sourceUrl.pathname),
      altText: source.altText,
      credit: source.credit,
      ...(source.photoRights ? { photoRights: source.photoRights } : {}),
    };
  }

  async create(input: unknown): Promise<ContentItem> {
    const parsed = contentInputSchema.parse(input);
    delete parsed.visualSource;
    parsed.assets = parsed.assets.map(markPhotoRightsPending);
    if (parsed.socialSlides) {
      parsed.socialSlides = parsed.socialSlides.map((slide) => ({
        ...slide,
        source: markPhotoRightsPending(slide.source),
      }));
    }
    if (parsed.channels.includes("instagram") && parsed.assets.length) parsed.visualSource = "photograph";
    if (!["idea", "draft"].includes(parsed.status)) {
      throw new Error("El contenido nuevo debe comenzar como idea o borrador");
    }
    if (parsed.idempotencyKey) {
      const existing = await this.store.findByIdempotencyKey(parsed.idempotencyKey);
      if (existing) return existing;
    }
    const duplicates = detectDuplicates(parsed, await this.store.list(), undefined, 0.82);
    if (duplicates.length) {
      if (parsed.idempotencyKey) {
        const existing = await this.store.findByIdempotencyKey(parsed.idempotencyKey);
        if (existing) return existing;
      }
      throw new DuplicateContentError(duplicates);
    }
    return this.store.create(parsed);
  }

  async prepareEditorialStoryDraft(
    template: SocialTemplate,
    input: {
      title: string;
      summary: string;
      headline: string;
      body: string;
      instagramCopy: string;
      source: string;
      sourceLabel: string;
      tags: string[];
      idempotencyKey: string;
      publicationStandardsRevision?: number;
      photo?: EditorialPressImage;
      editorialMetadata?: ContentItem["editorialMetadata"];
    },
  ): Promise<ContentItem> {
    if (template.status !== "published" || template.outputType !== "story" || !template.channels.includes("instagram"))
      throw new Error("La historia editorial necesita una plantilla publicada para Instagram");
    if (template.slides.length !== 1) throw new Error("La plantilla de historia editorial debe tener una sola lámina");
    const slide = template.slides[0]!;
    const values: Record<string, string> = {
      headline: input.headline,
      body: input.body,
      source: input.sourceLabel,
    };
    const data: Record<string, string> = {};
    for (const field of template.fields) {
      const value = values[field.key]?.trim() ?? "";
      if (field.required && !value) throw new Error(`Completá el campo «${field.label}» de la plantilla`);
      if (value.length > field.maxLength)
        throw new Error(`El campo «${field.label}» supera ${field.maxLength} caracteres`);
      data[field.key] = value;
    }
    if (!data[slide.titleField] || (slide.bodyField && !data[slide.bodyField]))
      throw new Error("La plantilla de historia no tiene campos compatibles con la noticia");
    const existing = await this.store.findByIdempotencyKey(input.idempotencyKey);
    const payloadMatches =
      existing?.title === input.title &&
      existing.summary === input.summary &&
      existing.instagramCopy === input.instagramCopy &&
      existing.source === input.source &&
      existing.socialTemplateId === template.id &&
      JSON.stringify(existing.socialTemplateData ?? {}) === JSON.stringify(data);
    if (existing && !payloadMatches) throw new ContentIdempotentOperationError("conflict");
    if (existing?.assets.length && existing.socialRenderedAt) return existing;
    const draft =
      existing ??
      (await this.store.create(
        contentInputSchema.parse({
          type: "story",
          title: input.title,
          summary: input.summary,
          body: input.body,
          status: "draft",
          channels: ["instagram"],
          visualSource: input.photo ? "photograph" : "brand_graphic",
          assets: [],
          instagramCopy: input.instagramCopy,
          tags: input.tags,
          source: input.source,
          notes: `Borrador diario automatizado. Requiere revisión editorial independiente; no está publicado ni programado. Estándares editoriales usados: revisión ${input.publicationStandardsRevision ?? 0}.`,
          author: "Afterstage",
          idempotencyKey: input.idempotencyKey,
          socialTemplateId: template.id,
          socialTemplateVersion: template.templateVersion,
          socialTemplateData: data,
          editorialMetadata: input.editorialMetadata,
        }),
      ));
    if (draft.status !== "draft" || draft.socialRenderedAt) return draft;
    let renderDraft = draft;
    if (input.photo && !draft.assets.length) {
      const sourceAssets = await this.persistCarouselImages(
        draft.id,
        [
          {
            buffer: input.photo.buffer,
            altText: input.photo.altText,
            credit: input.photo.credit,
            photoRights: input.photo.photoRights,
          },
        ],
        "jpeg",
      );
      const withPhoto = await this.store.update(draft.id, { assets: sourceAssets, photographer: input.photo.credit });
      if (!withPhoto) throw new Error("No se pudo guardar la foto de la historia");
      renderDraft = withPhoto;
    }
    const rendered = await this.templateRenderer.render(template, renderDraft, data);
    const jpegRendered = await Promise.all(
      rendered.map(async (image) => ({
        ...image,
        ...(input.photo ? { photoRights: input.photo.photoRights } : {}),
        buffer: await sharp(image.buffer).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer(),
      })),
    );
    const assets = await this.persistCarouselImages(draft.id, jpegRendered, "jpeg");
    const updated = await this.store.update(draft.id, {
      assets: assets.map((asset) => ({ ...asset, altText: `[Plantilla:${template.slug}] ${asset.altText}` })),
      socialTemplateId: template.id,
      socialTemplateVersion: template.templateVersion,
      socialTemplateData: data,
      socialRenderedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("No se pudo guardar la historia editorial");
    if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(draft.id, updated.assets);
    return updated;
  }

  /** Prepare a separate AfterStage teaser card only when today's feed carousel is already live. */
  async prepareDailyFeedTeaserStory(template: SocialTemplate, day: string): Promise<ContentItem | undefined> {
    const items = await this.store.list();
    if (items.some((item) => item.idempotencyKey === `daily-news-story:${day}:teaser`)) return;
    const dailyStoryCount = items.filter(
      (item) =>
        item.type === "story" &&
        (item.idempotencyKey ?? "").startsWith(`daily-news-story:${day}`) &&
        /^daily-news-story:\d{4}-\d{2}-\d{2}(?::(?:slot-[1-3]|teaser))?$/.test(item.idempotencyKey ?? ""),
    ).length;
    if (dailyStoryCount >= 2) return;
    const feed = items.find(
      (item) =>
        ([`weekly-news:${day}`, `weekly-news:${day}:feed-0915`, `weekly-news:${day}:feed-1415`].includes(
          editorialLaneKeyFor(item) ?? "",
        ) ||
          new RegExp(`^weekly-news:${day}:feed-review-[a-f0-9]{12}import sharp from "sharp";
import { argentinaFeedDay, isInstagramFeed, regularFeedOccupant } from "../domain/content/instagram-daily-quota.js";
import { isPreparationOnlyStory } from "./editorial-reserve.js";
import { analyzeInstagramGrowth, instagramObservationPriority } from "./instagram-growth.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { AiWriter, type GenerationKind } from "../infrastructure/integrations/ai.js";
import { InstagramMediaValidationError, MetaPublisher } from "../infrastructure/integrations/meta.js";
import { ContentStore, type ContentRepository } from "../infrastructure/persistence/content-store.js";
import {
  contentInputSchema,
  agentNoteInputSchema,
  imageInputSchema,
  photoRightsSchema,
  type AgentNoteInput,
  type ContentInput,
  type ContentItem,
  type ContentPatch,
  type ContentStatus,
  slugify,
} from "../domain/content/types.js";
import { parsePatch } from "../domain/parse-patch.js";
import { idempotencyKeySchema } from "../domain/idempotency.js";
import { assertTransition } from "../domain/content/workflow.js";
import { detectDuplicates, type DuplicateMatch } from "../domain/content/duplicate-detector.js";
import { MediaAssetStore } from "../infrastructure/persistence/media-assets.js";
import { InstagramCarouselRenderer } from "../infrastructure/integrations/instagram-carousel-renderer.js";
import {
  correctedCarouselImageSchema,
  instagramCarouselInputSchema,
  instagramCarouselUpdateSchema,
  instagramSocialPublicationInputSchema,
  instagramSocialPublicationUpdateSchema,
  type CarouselImageInput,
  type InstagramCarouselInput,
  type InstagramSocialPublicationInput,
  type InstagramSocialPublicationUpdate,
  type InstagramCarouselUpdate,
} from "../domain/content/social-carousel.js";
import type { SocialTemplate } from "../domain/content/social-template.js";
import type { EditorialPressImage } from "../infrastructure/integrations/editorial-press-image.js";
import { MediaAssetService } from "../infrastructure/integrations/media-storage.js";
import { SocialTemplateRenderer } from "../infrastructure/integrations/social-template-renderer.js";
import { OpenverseClient } from "../infrastructure/integrations/openverse.js";
import { publicationRevisionFor } from "../domain/content/publication-events.js";

export class InstagramDailyQuotaError extends Error {
  constructor() {
    super("El cupo regular de Instagram de hoy ya está ocupado. Un extra requiere autorización explícita y motivo.");
    this.name = "InstagramDailyQuotaError";
  }
}

export class DuplicateContentError extends Error {
  constructor(readonly matches: DuplicateMatch[]) {
    super(`Contenido duplicado detectado: ${matches.map((match) => match.item.id).join(", ")}`);
    this.name = "DuplicateContentError";
  }
}

export class ContentIdempotentOperationError extends Error {
  constructor(readonly reason: "pending" | "conflict") {
    super(
      reason === "pending"
        ? "La publicación con esta clave sigue pendiente de confirmación. Revisá su estado antes de volver a enviarla."
        : "La clave de idempotencia ya se usó con otros datos.",
    );
    this.name = "ContentIdempotentOperationError";
  }
}

export class EditorialReviewError extends Error {
  constructor(readonly reason: "disabled" | "stale_revision" | "conflict" | "not_reviewable" | "photo_rights_pending") {
    super(
      reason === "disabled"
        ? "La revisión editorial automatizada está desactivada"
        : reason === "stale_revision"
          ? "La pieza cambió desde la revisión; consultá la cola y evaluá su versión actual"
          : reason === "conflict"
            ? "La clave de revisión ya se usó con otra decisión"
            : reason === "photo_rights_pending"
              ? "La foto necesita un dictamen de derechos y pertinencia antes de aceptar la revisión editorial"
              : "La pieza no es un candidato editorial diario revisable",
    );
    this.name = "EditorialReviewError";
  }
}

const instagramScheduleNoticeMs = 60 * 60 * 1000;
const legacyRenderedStoryMediaError = "Instagram requiere al menos una imagen con URL pública";

/** Read-only normal-flow photo-rights preflight; does not authorize publishing. */
export function instagramPhotoRightsReadiness(item: ContentItem) {
  const applicable = item.channels.includes("instagram") && item.visualSource !== "brand_graphic";
  const sources = applicable ? (item.socialSlides?.map((slide) => slide.source) ?? item.assets) : [];
  const assets = sources.map((asset, index) => ({
    slide: index + 1,
    assetId: asset.id,
    status: asset.photoRights?.review.status ?? ("missing" as const),
  }));
  return { applicable, ready: assets.every(({ status }) => status === "approved"), assets };
}

const isHttpsUrl = (value: string | undefined) => {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
};

/** True only for a daily feed item with at least one original image linked to its source evidence. */
export function hasVerifiedDailyOriginalVisual(item: ContentItem) {
  const originals = item.socialSlides?.map((slide) => slide.source) ?? [];
  return (
    item.visualSource === "photograph" &&
    item.assets.length > 0 &&
    item.assets.every((asset) => asset.mediaType === "image" && isHttpsUrl(asset.url)) &&
    originals.length > 0 &&
    originals.every(
      (asset) =>
        asset.mediaType === "image" &&
        isHttpsUrl(asset.url) &&
        Boolean(asset.altText.trim()) &&
        Boolean(asset.credit.trim()) &&
        isHttpsUrl(asset.photoRights?.sourceUrl) &&
        isHttpsUrl(asset.photoRights?.evidenceUrl),
    )
  );
}

export class InstagramPublicationGuardError extends Error {
  constructor(readonly outcome: "in_progress" | "already_published" | "uncertain") {
    const messages = {
      in_progress: "La publicación de Instagram está en curso. Esperá su resultado antes de volver a intentar.",
      already_published: "Instagram ya publicó esta nota. No se volverá a enviar desde el flujo normal.",
      uncertain: "El resultado de Instagram es incierto. Revisá la cuenta antes de intentar otra publicación.",
    };
    super(messages[outcome]);
    this.name = "InstagramPublicationGuardError";
  }
}

const markPhotoRightsPending = (asset: ContentItem["assets"][number]) =>
  asset.photoRights
    ? { ...asset, photoRights: { ...asset.photoRights, review: { status: "pending" as const } } }
    : asset;

const isNativeEditorialKey = (value: string | undefined) =>
  /^(?:weekly-news:\d{4}-\d{2}-\d{2}(?::[a-z0-9-]+)?|editorial-extra:\d{4}-\d{2}-\d{2}:feed-[a-f0-9]{12})$/.test(
    value ?? "",
  );

const editorialLaneKeyFor = (item: ContentItem) => item.editorialLaneKey ?? item.idempotencyKey;

const instagramDraftSourceFingerprint = (item: ContentItem) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        title: item.title,
        summary: item.summary,
        body: item.body,
        instagramCopy: item.instagramCopy,
        tags: item.tags,
        source: item.source,
      }),
    )
    .digest("hex");

export class ContentManager {
  private readonly openverse = new OpenverseClient();
  constructor(
    readonly store: ContentRepository = new ContentStore(),
    private readonly ai = new AiWriter(),
    private readonly publisher = new MetaPublisher(),
    private readonly media = new MediaAssetStore(),
    private readonly carouselRenderer = new InstagramCarouselRenderer(),
    private readonly mediaStorage?: MediaAssetService,
    private readonly templateRenderer = new SocialTemplateRenderer(),
  ) {}

  private async persistCarouselImages(
    contentId: string,
    images: Array<{
      buffer: Buffer;
      altText: string;
      credit: string;
      photoRights?: EditorialPressImage["photoRights"];
    }>,
    format: "png" | "jpeg" = "png",
  ) {
    const imageMimeType: "image/png" | "image/jpeg" = format === "jpeg" ? "image/jpeg" : "image/png";
    const extension = format === "jpeg" ? "jpg" : "png";
    if (this.mediaStorage?.configured) {
      const grants = await this.mediaStorage.createUploadGrants(
        contentId,
        images.map((image, index) => ({
          name: `afterstage-carrusel-${index + 1}.${extension}`,
          contentType: imageMimeType,
          size: image.buffer.length,
        })),
      );
      const assets: ContentItem["assets"] = [];
      try {
        for (const [index, grant] of grants.entries()) {
          const uploaded = await fetch(grant.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": imageMimeType },
            body: new Uint8Array(images[index]!.buffer),
            signal: AbortSignal.timeout(20_000),
          });
          if (!uploaded.ok) throw new Error("No se pudo guardar una lámina en el almacenamiento de medios");
          assets.push({
            ...(await this.mediaStorage.completeUpload(grant.assetId)),
            localPath: "",
            altText: images[index]!.altText,
            credit: images[index]!.credit,
            ...(images[index]!.photoRights ? { photoRights: images[index]!.photoRights } : {}),
          });
        }
        return assets;
      } catch (error) {
        await Promise.all(grants.map((grant) => this.mediaStorage!.removeAsset(grant.assetId).catch(() => undefined)));
        throw error;
      }
    }

    return this.media.createImages(
      images.map((image, index) => ({
        base64: image.buffer.toString("base64"),
        mimeType: imageMimeType,
        filename: `afterstage-carrusel-${index + 1}.${extension}`,
        altText: image.altText,
        credit: image.credit,
        ...(image.photoRights ? { photoRights: image.photoRights } : {}),
      })),
    );
  }

  private async persistCarouselSources(
    contentId: string,
    slides: readonly { image: CarouselImageInput; text: string }[],
  ): Promise<NonNullable<ContentItem["socialSlides"]>> {
    if (!slides.length) return [];
    const originals = slides.map(({ image }) => {
      const raw = image.base64.trim();
      const dataUrl = raw.match(/^data:([^;,]+);base64,(.*)$/is);
      const base64 = (dataUrl?.[2] ?? raw).replace(/\s/g, "");
      const mimeType = image.mimeType ?? dataUrl?.[1] ?? "image/jpeg";
      return {
        base64,
        mimeType: mimeType as "image/jpeg" | "image/png" | "image/webp",
        filename: image.filename,
        altText: image.altText,
        credit: image.credit,
        photoRights: image.photoRights ? photoRightsSchema.parse(image.photoRights) : undefined,
      };
    });
    let sources: ContentItem["assets"];
    if (this.mediaStorage?.configured) {
      const grants = await this.mediaStorage.createUploadGrants(
        contentId,
        originals.map((image, index) => ({
          name: image.filename || `fuente-carrusel-${index + 1}.${image.mimeType.split("/")[1]}`,
          contentType: image.mimeType,
          size: Buffer.from(image.base64, "base64").length,
        })),
      );
      sources = [];
      try {
        for (const [index, grant] of grants.entries()) {
          const image = originals[index]!;
          const response = await fetch(grant.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": image.mimeType },
            body: new Uint8Array(Buffer.from(image.base64, "base64")),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error("No se pudo guardar una imagen fuente del carrusel");
          sources.push({
            ...(await this.mediaStorage.completeUpload(grant.assetId)),
            localPath: "",
            altText: image.altText,
            credit: image.credit,
            photoRights: image.photoRights ? photoRightsSchema.parse(image.photoRights) : undefined,
          });
        }
      } catch (error) {
        await Promise.all(grants.map((grant) => this.mediaStorage!.removeAsset(grant.assetId).catch(() => undefined)));
        throw error;
      }
    } else {
      sources = await this.media.createImages(originals);
      sources = sources.map((source, index) => ({
        ...source,
        photoRights: originals[index]?.photoRights ? photoRightsSchema.parse(originals[index]!.photoRights) : undefined,
      }));
    }
    return slides.map((slide, index) => ({ text: slide.text, source: sources[index]! }));
  }

  private async readCarouselSource(source: ContentItem["assets"][number]): Promise<CarouselImageInput> {
    const mediaBase =
      process.env.MEDIA_PUBLIC_BASE_URL ??
      process.env.PUBLIC_MEDIA_BASE_URL ??
      process.env.PUBLIC_BASE_URL ??
      process.env.CLOUDFLARE_TUNNEL_URL;
    if (!mediaBase) throw new Error("No se pudo localizar la imagen fuente del carrusel");
    const expectedOrigin = new URL(mediaBase).origin;
    const sourceUrl = new URL(source.url);
    if (sourceUrl.origin !== expectedOrigin)
      throw new Error("La imagen fuente no pertenece al almacenamiento de Afterstage");
    const response = await fetch(sourceUrl, { redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error("No se pudo recuperar una imagen fuente del borrador");
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!(mimeType === "image/jpeg" || mimeType === "image/png" || mimeType === "image/webp")) {
      throw new Error("El tipo de una imagen fuente guardada no es compatible");
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 2.5 * 1024 * 1024)
      throw new Error("Una imagen fuente del borrador supera 2,5 MiB");
    return {
      base64: bytes.toString("base64"),
      mimeType,
      filename: path.basename(sourceUrl.pathname),
      altText: source.altText,
      credit: source.credit,
      ...(source.photoRights ? { photoRights: source.photoRights } : {}),
    };
  }

  async create(input: unknown): Promise<ContentItem> {
    const parsed = contentInputSchema.parse(input);
    delete parsed.visualSource;
    parsed.assets = parsed.assets.map(markPhotoRightsPending);
    if (parsed.socialSlides) {
      parsed.socialSlides = parsed.socialSlides.map((slide) => ({
        ...slide,
        source: markPhotoRightsPending(slide.source),
      }));
    }
    if (parsed.channels.includes("instagram") && parsed.assets.length) parsed.visualSource = "photograph";
    if (!["idea", "draft"].includes(parsed.status)) {
      throw new Error("El contenido nuevo debe comenzar como idea o borrador");
    }
    if (parsed.idempotencyKey) {
      const existing = await this.store.findByIdempotencyKey(parsed.idempotencyKey);
      if (existing) return existing;
    }
    const duplicates = detectDuplicates(parsed, await this.store.list(), undefined, 0.82);
    if (duplicates.length) {
      if (parsed.idempotencyKey) {
        const existing = await this.store.findByIdempotencyKey(parsed.idempotencyKey);
        if (existing) return existing;
      }
      throw new DuplicateContentError(duplicates);
    }
    return this.store.create(parsed);
  }

  async prepareEditorialStoryDraft(
    template: SocialTemplate,
    input: {
      title: string;
      summary: string;
      headline: string;
      body: string;
      instagramCopy: string;
      source: string;
      sourceLabel: string;
      tags: string[];
      idempotencyKey: string;
      publicationStandardsRevision?: number;
      photo?: EditorialPressImage;
      editorialMetadata?: ContentItem["editorialMetadata"];
    },
  ): Promise<ContentItem> {
    if (template.status !== "published" || template.outputType !== "story" || !template.channels.includes("instagram"))
      throw new Error("La historia editorial necesita una plantilla publicada para Instagram");
    if (template.slides.length !== 1) throw new Error("La plantilla de historia editorial debe tener una sola lámina");
    const slide = template.slides[0]!;
    const values: Record<string, string> = {
      headline: input.headline,
      body: input.body,
      source: input.sourceLabel,
    };
    const data: Record<string, string> = {};
    for (const field of template.fields) {
      const value = values[field.key]?.trim() ?? "";
      if (field.required && !value) throw new Error(`Completá el campo «${field.label}» de la plantilla`);
      if (value.length > field.maxLength)
        throw new Error(`El campo «${field.label}» supera ${field.maxLength} caracteres`);
      data[field.key] = value;
    }
    if (!data[slide.titleField] || (slide.bodyField && !data[slide.bodyField]))
      throw new Error("La plantilla de historia no tiene campos compatibles con la noticia");
    const existing = await this.store.findByIdempotencyKey(input.idempotencyKey);
    const payloadMatches =
      existing?.title === input.title &&
      existing.summary === input.summary &&
      existing.instagramCopy === input.instagramCopy &&
      existing.source === input.source &&
      existing.socialTemplateId === template.id &&
      JSON.stringify(existing.socialTemplateData ?? {}) === JSON.stringify(data);
    if (existing && !payloadMatches) throw new ContentIdempotentOperationError("conflict");
    if (existing?.assets.length && existing.socialRenderedAt) return existing;
    const draft =
      existing ??
      (await this.store.create(
        contentInputSchema.parse({
          type: "story",
          title: input.title,
          summary: input.summary,
          body: input.body,
          status: "draft",
          channels: ["instagram"],
          visualSource: input.photo ? "photograph" : "brand_graphic",
          assets: [],
          instagramCopy: input.instagramCopy,
          tags: input.tags,
          source: input.source,
          notes: `Borrador diario automatizado. Requiere revisión editorial independiente; no está publicado ni programado. Estándares editoriales usados: revisión ${input.publicationStandardsRevision ?? 0}.`,
          author: "Afterstage",
          idempotencyKey: input.idempotencyKey,
          socialTemplateId: template.id,
          socialTemplateVersion: template.templateVersion,
          socialTemplateData: data,
          editorialMetadata: input.editorialMetadata,
        }),
      ));
    if (draft.status !== "draft" || draft.socialRenderedAt) return draft;
    let renderDraft = draft;
    if (input.photo && !draft.assets.length) {
      const sourceAssets = await this.persistCarouselImages(
        draft.id,
        [
          {
            buffer: input.photo.buffer,
            altText: input.photo.altText,
            credit: input.photo.credit,
            photoRights: input.photo.photoRights,
          },
        ],
        "jpeg",
      );
      const withPhoto = await this.store.update(draft.id, { assets: sourceAssets, photographer: input.photo.credit });
      if (!withPhoto) throw new Error("No se pudo guardar la foto de la historia");
      renderDraft = withPhoto;
    }
    const rendered = await this.templateRenderer.render(template, renderDraft, data);
    const jpegRendered = await Promise.all(
      rendered.map(async (image) => ({
        ...image,
        ...(input.photo ? { photoRights: input.photo.photoRights } : {}),
        buffer: await sharp(image.buffer).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer(),
      })),
    );
    const assets = await this.persistCarouselImages(draft.id, jpegRendered, "jpeg");
    const updated = await this.store.update(draft.id, {
      assets: assets.map((asset) => ({ ...asset, altText: `[Plantilla:${template.slug}] ${asset.altText}` })),
      socialTemplateId: template.id,
      socialTemplateVersion: template.templateVersion,
      socialTemplateData: data,
      socialRenderedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("No se pudo guardar la historia editorial");
    if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(draft.id, updated.assets);
    return updated;
  }

  /** Prepare a separate AfterStage teaser card only when today's feed carousel is already live. */
  async prepareDailyFeedTeaserStory(template: SocialTemplate, day: string): Promise<ContentItem | undefined> {
    const items = await this.store.list();
    if (items.some((item) => item.idempotencyKey === `daily-news-story:${day}:teaser`)) return;
    const dailyStoryCount = items.filter(
      (item) =>
        item.type === "story" &&
        (item.idempotencyKey ?? "").startsWith(`daily-news-story:${day}`) &&
        /^daily-news-story:\d{4}-\d{2}-\d{2}(?::(?:slot-[1-3]|teaser))?$/.test(item.idempotencyKey ?? ""),
    ).length;
    if (dailyStoryCount >= 2) return;
).test(editorialLaneKeyFor(item) ?? "")) &&
        item.type === "carousel" &&
        item.status === "published" &&
        Boolean(item.remoteIds.instagram || item.publishedMediaId) &&
        (item.socialSlides?.length ?? 0) > 1,
    );
    if (!feed) return;
    const headline = feed.title.trim().length <= 100 ? feed.title.trim() : `${feed.title.trim().slice(0, 97)}…`;
    const cta = "Carrusel completo en el perfil de AfterStage.";
    const summary = feed.summary.trim().replace(/\s+/g, " ");
    const teaserSummary = summary.slice(0, Math.max(0, 180 - cta.length - 3)).trim() || headline;
    const body = `${teaserSummary} · ${cta}`;
    return this.prepareEditorialStoryDraft(template, {
      title: `En el perfil: ${headline}`.slice(0, 100),
      summary: feed.summary,
      headline,
      body,
      instagramCopy: `${headline}. ${summary.slice(0, 700)} Ya está el carrusel completo en el perfil de AfterStage.`,
      source: feed.source || "AfterStage · carrusel publicado",
      sourceLabel: "AfterStage",
      tags: ["música", "historia diaria", "teaser de carrusel"],
      idempotencyKey: `daily-news-story:${day}:teaser`,
      editorialMetadata: {
        ...(feed.editorialMetadata?.candidateId ? { candidateId: feed.editorialMetadata.candidateId } : {}),
        pillar: feed.editorialMetadata?.pillar ?? "actualidad",
        topic: "resumen de carrusel publicado",
        dayType: "normal",
      },
    });
  }

  async prepareEditorialGraphic(
    template: SocialTemplate,
    copy: Pick<
      ContentInput,
      "title" | "slug" | "summary" | "instagramCopy" | "source" | "notes" | "tags" | "editorialMetadata"
    > & {
      idempotencyKey: string;
    },
    slides: readonly { eyebrow: string; title: string; body: string }[],
    format: "png" | "jpeg" = "png",
    requiresRealPhoto = false,
  ): Promise<ContentItem> {
    if (template.status !== "published" || !template.channels.includes("instagram"))
      throw new Error("El formato editorial no está habilitado para Instagram");
    if (!slides.length || slides.length > 9) throw new Error("La gráfica editorial admite entre una y nueve láminas");
    const data = Object.fromEntries(
      slides.flatMap(({ title, body }, index) => [
        [`headline${index}`, title],
        [`body${index}`, body],
      ]),
    );
    const renderData = { ...data, requiresRealPhoto: String(requiresRealPhoto) };
    const existing = await this.store.findByIdempotencyKey(copy.idempotencyKey);
    if (existing) {
      const payloadMatches =
        existing.title === copy.title &&
        existing.summary === copy.summary &&
        existing.instagramCopy === copy.instagramCopy &&
        existing.source === copy.source &&
        JSON.stringify(existing.editorialMetadata ?? {}) === JSON.stringify(copy.editorialMetadata ?? {}) &&
        existing.socialTemplateId === template.id &&
        JSON.stringify(existing.socialTemplateData ?? {}) === JSON.stringify(renderData);
      if (!payloadMatches) throw new ContentIdempotentOperationError("conflict");
      if (existing.assets.length) return existing;
    }
    const draft =
      existing ??
      (await this.store.create(
        contentInputSchema.parse({
          ...copy,
          type: slides.length > 1 ? "carousel" : "post",
          channels: ["instagram"],
          visualSource: "brand_graphic",
          requiresRealPhoto,
          status: "draft",
          author: "Afterstage",
          socialTemplateId: template.id,
          editorialMetadata: copy.editorialMetadata,
          socialTemplateVersion: template.templateVersion,
          socialTemplateData: renderData,
        }),
      ));
    if (draft.title !== copy.title || JSON.stringify(draft.socialTemplateData ?? {}) !== JSON.stringify(renderData))
      throw new ContentIdempotentOperationError("conflict");
    if (draft.status !== "draft" || draft.assets.length) return draft;
    const layout = slides.map(({ eyebrow }, index) => {
      const titleField = `headline${index}`;
      const bodyField = `body${index}`;
      return {
        eyebrow,
        titleField,
        bodyField,
        accent: template.visualStyle.palette.accent,
        background: template.visualStyle.palette.background,
      };
    });
    const graphics = await this.templateRenderer.render(
      { ...template, artworkSvg: "", slides: layout, canvas: { width: 1080, height: 1350 } },
      draft,
      data,
    );
    const rendered =
      format === "jpeg"
        ? await Promise.all(
            graphics.map(async (image) => ({
              ...image,
              buffer: await sharp(image.buffer).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer(),
            })),
          )
        : graphics;
    const assets = await this.persistCarouselImages(draft.id, rendered, format);
    const updated = await this.store.update(draft.id, {
      assets: assets.map((asset) => ({ ...asset, altText: `[Plantilla:${template.slug}] ${asset.altText}` })),
      visualSource: "brand_graphic",
      socialTemplateId: template.id,
      socialTemplateVersion: template.templateVersion,
      socialTemplateData: renderData,
      socialRenderedAt: new Date().toISOString(),
    });
    if (!updated) throw new Error("No se pudo guardar la gráfica editorial");
    if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(draft.id, assets);
    return updated;
  }

  async prepareEditorialPressGraphic(
    template: SocialTemplate,
    copy: Pick<ContentInput, "title" | "slug" | "summary" | "body" | "instagramCopy" | "tags"> & {
      source: string;
      sourceLabel: string;
      idempotencyKey: string;
      notes: string;
      carouselSlides: Array<{ title: string; body: string }>;
    },
    photo: EditorialPressImage,
    additionalPhotos: EditorialPressImage[] = [],
  ): Promise<ContentItem> {
    if (template.status !== "published" || !template.channels.includes("instagram"))
      throw new Error("La novedad necesita una plantilla de Instagram publicada");
    if (copy.carouselSlides.length < 2 || copy.carouselSlides.length > 4)
      throw new Error(
        "El carrusel editorial necesita entre dos y cuatro láminas de contexto además de la foto de portada",
      );
    if (additionalPhotos.length > 1)
      throw new Error("El carrusel editorial admite una segunda imagen original como máximo");
    const sourcePhotos = [photo, ...additionalPhotos].filter(
      (candidate, index, all) =>
        all.findIndex(
          (other) =>
            createHash("sha256").update(other.buffer).digest("hex") ===
            createHash("sha256").update(candidate.buffer).digest("hex"),
        ) === index,
    );
    const contextSlides = copy.carouselSlides.slice(0, 5 - sourcePhotos.length);
    const values: Record<string, string> = {
      headline: copy.title,
      summary: copy.summary,
      context: copy.summary,
      source: copy.sourceLabel,
    };
    const data: Record<string, string> = {};
    for (const field of template.fields) {
      const value = values[field.key]?.trim() ?? "";
      if (field.required && !value) throw new Error(`Completá el campo «${field.label}» de la plantilla`);
      if (value.length > field.maxLength)
        throw new Error(`El campo «${field.label}» supera ${field.maxLength} caracteres`);
      data[field.key] = value;
    }
    if (!data[template.slides[0]?.titleField ?? "headline"])
      throw new Error("La plantilla no tiene un campo de titular compatible");
    const provenance = sourcePhotos
      .map(
        (sourcePhoto) =>
          `Imagen original: ${sourcePhoto.imageUrl} · Fuente de imagen: ${sourcePhoto.sourcePageUrl} · Crédito indicado por la fuente: ${sourcePhoto.credit} · Licencia/permiso configurado: ${sourcePhoto.photoRights.license} ${sourcePhoto.photoRights.licenseVersion} (${sourcePhoto.photoRights.licenseUrl})`,
      )
      .join(" · ");
    const source = [copy.source, provenance].filter(Boolean).join(" · ").slice(0, 500);
    const notes = [
      copy.notes,
      "Imagen de prensa original; crédito y procedencia guardados en el registro.",
      "Derechos y autenticidad permanecen pendientes de revisión; no publicar hasta aprobarlos.",
    ]
      .filter(Boolean)
      .join(" ");
    const editorialData = {
      ...data,
      carouselSlides: JSON.stringify(contextSlides),
      photoUrls: JSON.stringify(sourcePhotos.map((sourcePhoto) => sourcePhoto.imageUrl)),
    };
    const existing = await this.store.findByIdempotencyKey(copy.idempotencyKey);
    const payloadMatches =
      existing?.title === copy.title &&
      existing.summary === copy.summary &&
      existing.instagramCopy === copy.instagramCopy &&
      existing.source === source &&
      existing.socialTemplateId === template.id &&
      JSON.stringify(existing.socialTemplateData ?? {}) === JSON.stringify(editorialData);
    if (existing && !payloadMatches) throw new ContentIdempotentOperationError("conflict");
    if (existing?.assets.length) return existing;
    const draft =
      existing ??
      (await this.store.create(
        contentInputSchema.parse({
          ...copy,
          source,
          notes,
          type: "carousel",
          channels: ["instagram"],
          visualSource: "photograph",
          status: "draft",
          author: "Afterstage",
          photographer: photo.credit,
          assets: [],
          socialTemplateId: template.id,
          socialTemplateVersion: template.templateVersion,
          socialTemplateData: editorialData,
        }),
      ));
    if (draft.title !== copy.title || JSON.stringify(draft.socialTemplateData ?? {}) !== JSON.stringify(editorialData))
      throw new ContentIdempotentOperationError("conflict");
    if (draft.status !== "draft" || draft.assets.length) return draft;
    const renderedPhotos = await Promise.all(
      sourcePhotos.map(async (sourcePhoto) => ({
        buffer: await sharp(sourcePhoto.buffer, { failOn: "error", limitInputPixels: 40_000_000 })
          .rotate()
          .resize(template.canvas.width, template.canvas.height, {
            fit: "contain",
            background: template.visualStyle.palette.background,
          })
          .jpeg({ quality: 94, chromaSubsampling: "4:4:4" })
          .toBuffer(),
        altText: sourcePhoto.altText,
        credit: sourcePhoto.credit,
        photoRights: sourcePhoto.photoRights,
      })),
    );
    const slideData = Object.fromEntries(
      contextSlides.flatMap((slide, index) => [
        [`carouselTitle${index}`, slide.title],
        [`carouselBody${index}`, slide.body],
      ]),
    );
    const graphics = await this.templateRenderer.render(
      {
        ...template,
        artworkSvg: "",
        outputType: "carousel",
        visualStyle: { ...template.visualStyle, layout: "type-poster" },
        slides: contextSlides.map((_, index) => ({
          eyebrow: index === 0 ? "EL DATO" : "CONTEXTO",
          titleField: `carouselTitle${index}`,
          bodyField: `carouselBody${index}`,
          accent: template.visualStyle.palette.accent,
          background: template.visualStyle.palette.background,
        })),
      },
      draft,
      slideData,
    );
    const gridIndex = sourcePhotos.findIndex(
      (image, index) => index > 0 && /(?:grilla|lineup|cartel) oficial/i.test(image.altText),
    );
    const graphicImages = await Promise.all(
      graphics.map(async (image, index) => ({
        ...image,
        buffer: await sharp(image.buffer).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer(),
        altText: `${contextSlides[index]!.title}. ${contextSlides[index]!.body}`,
      })),
    );
    const orderedPhotos = renderedPhotos.map((image, index) => ({ image, index }));
    const ordered =
      gridIndex > 0
        ? [
            orderedPhotos[0]!,
            orderedPhotos[gridIndex]!,
            ...orderedPhotos.slice(1).filter(({ index }) => index !== gridIndex),
          ]
        : orderedPhotos;
    const rendered =
      gridIndex > 0
        ? [
            ...ordered.slice(0, 2).map(({ image }) => image),
            ...graphicImages,
            ...ordered.slice(2).map(({ image }) => image),
          ]
        : [ordered[0]!.image, ...graphicImages, ...ordered.slice(1).map(({ image }) => image)];
    const photoPositions = new Map<number, number>();
    ordered.forEach(({ index }, position) => {
      photoPositions.set(index, position < (gridIndex > 0 ? 2 : 1) ? position : position + graphicImages.length);
    });
    const assets = await this.persistCarouselImages(draft.id, rendered, "jpeg");
    const prefixedAssets = assets.map((asset) => ({
      ...asset,
      altText: `[Plantilla:${template.slug}] ${asset.altText}`,
    }));
    const updated = await this.store.update(draft.id, {
      assets: prefixedAssets,
      socialSlides: renderedPhotos.map((sourcePhoto, index) => ({
        text: sourcePhoto.altText,
        source: prefixedAssets[photoPositions.get(index)!]!,
      })),
      photographer: photo.credit,
      visualSource: "photograph",
      socialTemplateId: template.id,
      socialTemplateVersion: template.templateVersion,
      socialRenderedAt: new Date().toISOString(),
      notes,
    });
    if (!updated) throw new Error("No se pudo guardar el afiche editorial");
    if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(draft.id, prefixedAssets);
    return updated;
  }

  async scheduleRecurringStory(input: {
    seriesId: string;
    runDate: string;
    index: number;
    scheduledAt: string;
    template: SocialTemplate;
    data: Record<string, string>;
  }): Promise<ContentItem> {
    const { template } = input;
    if (template.status !== "published" || template.outputType !== "story" || !template.artworkSvg)
      throw new Error("La secuencia automática necesita una plantilla editable de historia publicada");
    if (!template.channels.includes("instagram")) throw new Error("La plantilla no está habilitada para Instagram");
    for (const field of template.fields) {
      const value = input.data[field.key]?.trim() ?? "";
      if (field.required && !value) throw new Error(`Completá el campo «${field.label}» de la plantilla`);
      if (value.length > field.maxLength)
        throw new Error(`El campo «${field.label}» supera ${field.maxLength} caracteres`);
    }
    const idempotencyKey = `social-series:${input.seriesId}:${input.runDate}:${input.index + 1}`;
    const existing = await this.store.findByIdempotencyKey(idempotencyKey);
    if (existing?.assets.length) return existing;
    const shell =
      existing ??
      (await this.store.create(
        contentInputSchema.parse({
          type: "story",
          title: `${template.name} · ${input.runDate}`,
          summary: template.name,
          body: template.description,
          status: "scheduled",
          channels: ["instagram"],
          visualSource: "brand_graphic",
          assets: [],
          instagramCopy: [
            [input.data.headline1, input.data.headline2, input.data.headline3].filter(Boolean).join(" "),
            [input.data.body1, input.data.body2, input.data.body3].filter(Boolean).join(" "),
            "Conocé Afterstage y escribinos desde afterstage.ar.",
          ]
            .filter(Boolean)
            .join("\n\n"),
          facebookCopy: "",
          tags: ["afterstage", "historias"],
          scheduledAt: input.scheduledAt,
          notes: "Historia institucional generada desde una plantilla editable de Afterstage.",
          author: "Afterstage",
          photographer: "",
          source: template.name,
          seoTitle: "",
          seoDescription: "",
          canonicalUrl: "",
          featured: false,
          idempotencyKey,
          socialTemplateId: template.id,
          socialTemplateVersion: template.templateVersion,
          socialTemplateData: input.data,
          socialRenderedAt: null,
        }),
      ));
    let assets: ContentItem["assets"] = [];
    try {
      const rendered = await this.templateRenderer.render(template, shell, input.data);
      assets = await this.persistCarouselImages(shell.id, rendered);
      const updated = await this.store.update(shell.id, {
        assets: assets.map((asset) => ({ ...asset, altText: `[Plantilla:${template.slug}] ${asset.altText}` })),
        socialTemplateId: template.id,
        socialTemplateVersion: template.templateVersion,
        socialTemplateData: input.data,
        socialRenderedAt: new Date().toISOString(),
      });
      if (!updated) throw new Error("No se pudo guardar la historia generada");
      if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(shell.id, updated.assets);
      return updated;
    } catch (error) {
      if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(shell.id, []).catch(() => undefined);
      else await this.media.remove(assets);
      await this.store.remove(shell.id).catch(() => false);
      throw error;
    }
  }

  async createAgentNote(input: unknown, idempotencyScope = "global"): Promise<ContentItem> {
    const parsed = agentNoteInputSchema.parse(input) as AgentNoteInput;
    const idempotencyKey = parsed.idempotencyKey ? `${idempotencyScope}:${parsed.idempotencyKey}` : undefined;
    if (idempotencyKey) {
      const existing = await this.store.findByIdempotencyKey(idempotencyKey);
      if (existing) return existing;
    }
    const assets = await this.media.createImages(parsed.images);
    try {
      const created = await this.create({
        type: "article",
        title: parsed.title,
        summary: parsed.summary,
        body: parsed.body,
        instagramCopy: parsed.instagramCopy,
        facebookCopy: parsed.facebookCopy,
        status: "draft",
        channels: parsed.channels,
        tags: parsed.tags,
        source: parsed.source,
        assets,
        idempotencyKey,
      });
      const storedAssetIds = new Set(created.assets.map((asset) => asset.id));
      if (assets.some((asset) => !storedAssetIds.has(asset.id))) await this.media.remove(assets);
      return created;
    } catch (error) {
      await this.media.remove(assets);
      throw error;
    }
  }

  async addImages(id: string, input: unknown): Promise<ContentItem> {
    const current = await this.required(id);
    const images = imageInputSchema.array().min(1).max(10).parse(input);
    const assets = await this.media.createImages(images);
    try {
      const fulfillsPhotoRequirement =
        current.requiresRealPhoto &&
        assets.some((asset) => asset.mediaType === "image" && asset.photoRights?.allowedUses.includes("instagram"));
      const updatedAssets = fulfillsPhotoRequirement
        ? assets.map((asset) => ({
            ...asset,
            altText: `[Plantilla:${current.socialTemplateId ?? "noticia-musical"}] ${asset.altText}`,
          }))
        : assets;
      const updated = await this.store.update(id, {
        assets: fulfillsPhotoRequirement
          ? [...updatedAssets, ...current.assets]
          : [...current.assets, ...updatedAssets],
        ...(fulfillsPhotoRequirement
          ? {
              requiresRealPhoto: false,
              visualSource: "photograph" as const,
              notes: current.notes.replace(
                /Foto real, afiche oficial o tapa pendiente\. El carrusel no se puede aprobar ni publicar hasta adjuntar y revisar un original válido\./,
                "Foto real adjunta; se conserva su crédito y la procedencia disponible en la ficha.",
              ),
              socialSlides: updatedAssets.map((asset) => ({ text: asset.altText, source: asset })),
            }
          : {}),
      });
      if (!updated) throw new Error("Contenido no encontrado");
      return updated;
    } catch (error) {
      await this.media.remove(assets);
      throw error;
    }
  }

  async createInstagramCarousel(input: unknown, actorId: string, template: SocialTemplate): Promise<ContentItem> {
    const parsed = instagramCarouselInputSchema.parse(input) as InstagramCarouselInput;
    if (parsed.templateId !== template.id)
      throw new Error("La plantilla seleccionada no coincide con el identificador enviado");
    if (
      template.status !== "published" ||
      template.outputType !== "carousel" ||
      !template.channels.includes("instagram")
    ) {
      throw new Error("La plantilla no está publicada para carruseles de Instagram");
    }

    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          templateId: template.id,
          title: parsed.title,
          instagramCopy: parsed.instagramCopy,
          editorialMetadata: parsed.editorialMetadata,
          slides: parsed.slides.map((slide) => ({
            image: createHash("sha256").update(slide.image.base64).digest("hex"),
            text: slide.text,
          })),
        }),
      )
      .digest("hex");
    const idempotencyKey = `instagram-carousel:${actorId}:${fingerprint}`;
    const existing = await this.store.findByIdempotencyKey(idempotencyKey);
    if (existing) return existing;

    const rendered = await this.carouselRenderer.render(template, parsed.title, parsed.slides);
    const shell = await this.store.create(
      contentInputSchema.parse({
        type: "carousel",
        visualSource: "photograph",
        title: parsed.title,
        slug: `instagram-${slugify(parsed.title).slice(0, 185)}-${fingerprint.slice(0, 8)}`,
        summary: parsed.slides[0]!.text,
        body: parsed.slides.map((slide, index) => `Lámina ${index + 1}: ${slide.text}`).join("\n\n"),
        status: "draft",
        channels: ["instagram"],
        assets: [],
        instagramCopy: parsed.instagramCopy,
        tags: parsed.tags,
        source: parsed.source,
        author: parsed.author,
        photographer: parsed.photographer,
        editorialMetadata: parsed.editorialMetadata,
        socialTemplateId: template.id,
        socialTemplateVersion: template.templateVersion,
        socialRenderedAt: null,
        idempotencyKey,
      }),
    );
    if (shell.assets.length) return shell;

    let assets: ContentItem["assets"] = [];
    let socialSlides: NonNullable<ContentItem["socialSlides"]> = [];
    try {
      socialSlides = await this.persistCarouselSources(shell.id, parsed.slides);
      assets = await this.persistCarouselImages(shell.id, rendered);
      const updated = await this.store.update(shell.id, {
        assets,
        socialSlides,
        socialRenderedAt: new Date().toISOString(),
      });
      if (!updated) throw new Error("No se pudo completar el borrador del carrusel");
      if (this.mediaStorage?.configured) {
        await this.mediaStorage.syncContentAssets(shell.id, [
          ...updated.assets,
          ...(updated.socialSlides ?? []).map((slide) => slide.source),
        ]);
      }
      return updated;
    } catch (error) {
      if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(shell.id, []).catch(() => undefined);
      else await this.media.remove([...assets, ...socialSlides.map((slide) => slide.source)]);
      await this.store.remove(shell.id);
      throw error;
    }
  }

  async createInstagramSocialPublication(
    input: unknown,
    actorId: string,
    template: SocialTemplate,
    idempotencyKeyOverride?: string,
  ): Promise<ContentItem> {
    const parsed = instagramSocialPublicationInputSchema.parse(input) as InstagramSocialPublicationInput;
    if (parsed.templateId !== template.id || parsed.type !== template.outputType)
      throw new Error("El formato y la plantilla seleccionada no coinciden");
    if (template.status !== "published" || !["post", "story"].includes(template.outputType))
      throw new Error("La plantilla no está publicada para posts o historias de Instagram");
    if (!template.channels.includes("instagram")) throw new Error("La plantilla no está habilitada para Instagram");
    if (parsed.type === "post" && parsed.slides.length !== 1)
      throw new Error("Una publicación simple debe tener una lámina");
    if (parsed.type === "story" && parsed.slides.length !== 1)
      throw new Error("Una historia de Instagram debe tener una lámina");

    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          type: parsed.type,
          templateId: template.id,
          title: parsed.title,
          instagramCopy: parsed.instagramCopy,
          editorialMetadata: parsed.editorialMetadata,
          slides: parsed.slides.map((slide) => ({
            image: createHash("sha256").update(slide.image.base64).digest("hex"),
            text: slide.text,
          })),
        }),
      )
      .digest("hex");
    const idempotencyKey = idempotencyKeyOverride
      ? idempotencyKeySchema.parse(idempotencyKeyOverride)
      : `instagram-${parsed.type}:${actorId}:${fingerprint}`;
    const existing = await this.store.findByIdempotencyKey(idempotencyKey);
    if (existing) return existing;

    const rendered = await this.carouselRenderer.render(template, parsed.title, parsed.slides);
    const shell = await this.store.create(
      contentInputSchema.parse({
        type: parsed.type,
        visualSource: "photograph",
        title: parsed.title,
        slug: `instagram-${parsed.type}-${slugify(parsed.title).slice(0, 175)}-${fingerprint.slice(0, 8)}`,
        summary: parsed.slides[0]!.text,
        body: parsed.slides.map((slide, index) => `Lámina ${index + 1}: ${slide.text}`).join("\n\n"),
        status: "draft",
        channels: ["instagram"],
        assets: [],
        instagramCopy: parsed.instagramCopy,
        tags: parsed.tags,
        source: parsed.source,
        author: parsed.author,
        photographer: parsed.photographer,
        editorialMetadata: parsed.editorialMetadata,
        socialTemplateId: template.id,
        socialTemplateVersion: template.templateVersion,
        socialRenderedAt: null,
        idempotencyKey,
      }),
    );
    let assets: ContentItem["assets"] = [];
    let socialSlides: NonNullable<ContentItem["socialSlides"]> = [];
    try {
      socialSlides = await this.persistCarouselSources(shell.id, parsed.slides);
      assets = await this.persistCarouselImages(shell.id, rendered);
      const updated = await this.store.update(shell.id, {
        assets,
        socialSlides,
        socialRenderedAt: new Date().toISOString(),
      });
      if (!updated) throw new Error("No se pudo completar el borrador de Instagram");
      if (this.mediaStorage?.configured) {
        await this.mediaStorage.syncContentAssets(shell.id, [
          ...updated.assets,
          ...(updated.socialSlides ?? []).map((slide) => slide.source),
        ]);
      }
      return updated;
    } catch (error) {
      if (this.mediaStorage?.configured) await this.mediaStorage.syncContentAssets(shell.id, []).catch(() => undefined);
      else await this.media.remove([...assets, ...socialSlides.map((slide) => slide.source)]);
      await this.store.remove(shell.id);
      throw error;
    }
  }

  async updateInstagramSocialPublication(
    publicationId: string,
    input: unknown,
    template: SocialTemplate,
  ): Promise<ContentItem> {
    const parsed = instagramSocialPublicationUpdateSchema.parse(input) as InstagramSocialPublicationUpdate;
    if (parsed.templateId !== template.id || parsed.type !== template.outputType)
      throw new Error("El formato y la plantilla seleccionada no coinciden");
    if (template.status !== "published" || !["post", "story"].includes(template.outputType))
      throw new Error("La plantilla no está publicada para posts o historias de Instagram");
    if (!template.channels.includes("instagram")) throw new Error("La plantilla no está habilitada para Instagram");
    if (parsed.type === "post" && parsed.slides.length !== 1)
      throw new Error("Una publicación simple debe tener una lámina");
    if (parsed.type === "story" && parsed.slides.length !== 1)
      throw new Error("Una historia de Instagram debe tener una lámina");

    const item = await this.required(publicationId);
    if (item.type !== parsed.type || !item.channels.includes("instagram") || item.status !== "draft")
      throw new Error("Solo se pueden editar borradores de Instagram del mismo formato");
    const oldSlides = item.socialSlides ?? [];
    const slides = await Promise.all(
      parsed.slides.map(async (slide) => {
        if (slide.image) return { text: slide.text, image: slide.image };
        const source = oldSlides.find((entry) => entry.source.id === slide.sourceAssetId)?.source;
        if (!source) throw new Error("Volvé a cargar la imagen original de cada lámina que quieras mantener.");
        return { text: slide.text, image: await this.readCarouselSource(source) };
      }),
    );
    const rendered = await this.carouselRenderer.render(template, parsed.title, slides);
    const oldAssets = item.assets;
    const oldSources = oldSlides.map((slide) => slide.source);
    let assets: ContentItem["assets"] = [];
    let socialSlides: NonNullable<ContentItem["socialSlides"]> = [];
    let committed = false;
    try {
      socialSlides = await this.persistCarouselSources(item.id, slides);
      assets = await this.persistCarouselImages(item.id, rendered);
      const updated = await this.store.update(item.id, {
        title: parsed.title,
        summary: slides[0]!.text,
        body: slides.map((slide, index) => `Lámina ${index + 1}: ${slide.text}`).join("\n\n"),
        instagramCopy: parsed.instagramCopy,
        source: parsed.source,
        author: parsed.author,
        photographer: parsed.photographer,
        tags: parsed.tags,
        assets,
        socialSlides,
        socialTemplateId: template.id,
        socialTemplateVersion: template.templateVersion,
        socialRenderedAt: new Date().toISOString(),
      });
      if (!updated) throw new Error("No se pudo actualizar el borrador de Instagram");
      committed = true;
      if (this.mediaStorage?.configured) {
        await this.mediaStorage.syncContentAssets(item.id, [
          ...updated.assets,
          ...(updated.socialSlides ?? []).map((slide) => slide.source),
        ]);
      } else {
        await this.media.remove([...oldAssets, ...oldSources]).catch(() => undefined);
      }
      return updated;
    } catch (error) {
      if (!committed) {
        if (this.mediaStorage?.configured)
          await this.mediaStorage.syncContentAssets(item.id, [...oldAssets, ...oldSources]).catch(() => undefined);
        else await this.media.remove([...assets, ...socialSlides.map((slide) => slide.source)]);
      }
      throw error;
    }
  }

  async updateInstagramCarousel(publicationId: string, input: unknown, template: SocialTemplate): Promise<ContentItem> {
    const parsed = instagramCarouselUpdateSchema.parse(input) as InstagramCarouselUpdate;
    if (parsed.templateId !== template.id)
      throw new Error("La plantilla seleccionada no coincide con el identificador enviado");
    if (
      template.status !== "published" ||
      template.outputType !== "carousel" ||
      !template.channels.includes("instagram")
    ) {
      throw new Error("La plantilla no está publicada para carruseles de Instagram");
    }
    const item = await this.required(publicationId);
    if (item.type !== "carousel" || !item.channels.includes("instagram") || item.status !== "draft") {
      throw new Error("Solo se pueden editar carruseles de Instagram que sigan en borrador");
    }
    const oldSlides = item.socialSlides ?? [];
    const legacySources = oldSlides.length !== item.assets.length;
    const templateChanged = item.socialTemplateId !== template.id;
    if (legacySources && parsed.slides.some((slide) => !slide.image)) {
      throw new Error(
        "Este borrador anterior no conserva las fotos originales. Volvé a cargar una imagen en cada lámina para editarlo.",
      );
    }
    const previousIndices = parsed.slides.map((slide, index) => {
      if (!slide.sourceAssetId) return index;
      const previousIndex = oldSlides.findIndex((current) => current.source.id === slide.sourceAssetId);
      if (previousIndex < 0)
        throw new Error("Una lámina ya no pertenece a este borrador. Actualizá la pantalla e intentá de nuevo.");
      return previousIndex;
    });
    if (!legacySources && parsed.slides.some((slide, index) => !slide.image && !oldSlides[previousIndices[index]!])) {
      throw new Error("Cargá una imagen en cada lámina nueva.");
    }

    const changedSlides = new Set<number>();
    if (templateChanged) parsed.slides.forEach((_, index) => changedSlides.add(index));
    if (parsed.title !== item.title) changedSlides.add(0);
    parsed.slides.forEach((slide, index) => {
      const previousIndex = previousIndices[index]!;
      if (
        slide.image ||
        slide.text !== oldSlides[previousIndex]?.text ||
        previousIndex !== index ||
        (legacySources && !oldSlides.length)
      ) {
        changedSlides.add(index);
      }
    });

    const sourceInputs = changedSlides.size
      ? await Promise.all(
          parsed.slides.map(async (slide, index) => {
            if (slide.image) return slide.image;
            const source = oldSlides[previousIndices[index]!]?.source;
            if (!source) throw new Error(`Cargá una imagen para la lámina ${index + 1}.`);
            return this.readCarouselSource(source);
          }),
        )
      : [];
    const renderSlides = changedSlides.size
      ? parsed.slides.map((slide, index) => ({ image: sourceInputs[index]!, text: slide.text }))
      : [];

    let newSources: ContentItem["assets"] = [];
    let newRendered: ContentItem["assets"] = [];
    let committed = false;
    try {
      const sourceSlides = parsed.slides
        .map((slide, index) => (slide.image ? { index, image: slide.image, text: slide.text } : null))
        .filter((slide): slide is { index: number; image: CarouselImageInput; text: string } => Boolean(slide));
      if (sourceSlides.length) {
        const persisted = await this.persistCarouselSources(
          publicationId,
          sourceSlides.map(({ image, text }) => ({ image, text })),
        );
        newSources = persisted.map((slide) => slide.source);
      }

      const rendered = changedSlides.size
        ? await this.carouselRenderer.render(template, parsed.title, renderSlides)
        : [];
      if (changedSlides.size) {
        const changedIndices = [...changedSlides].sort((left, right) => left - right);
        newRendered = await this.persistCarouselImages(
          publicationId,
          changedIndices.map((index) => rendered[index]!),
        );
      }

      const nextSourceAssets = [...parsed.slides].map((slide, index) => {
        if (slide.image) {
          const newSourceIndex = sourceSlides.findIndex((sourceSlide) => sourceSlide.index === index);
          const source = newSources[newSourceIndex];
          if (!source) throw new Error(`No se pudo guardar la imagen de la lámina ${index + 1}`);
          return { text: slide.text, source };
        }
        return { text: slide.text, source: oldSlides[previousIndices[index]!]!.source };
      });
      const renderedAssetByIndex = new Map<number, ContentItem["assets"][number]>();
      [...changedSlides]
        .sort((left, right) => left - right)
        .forEach((slideIndex, renderedIndex) => {
          renderedAssetByIndex.set(slideIndex, newRendered[renderedIndex]!);
        });
      const nextAssets = parsed.slides.map(
        (_, index) => renderedAssetByIndex.get(index) ?? item.assets[previousIndices[index]!]!,
      );
      const updated = await this.store.update(publicationId, {
        title: parsed.title,
        summary: parsed.slides[0]!.text,
        body: parsed.slides.map((slide, index) => `Lámina ${index + 1}: ${slide.text}`).join("\n\n"),
        instagramCopy: parsed.instagramCopy,
        tags: parsed.tags,
        source: parsed.source,
        author: parsed.author,
        photographer: parsed.photographer,
        socialTemplateId: template.id,
        socialTemplateVersion: template.templateVersion,
        assets: nextAssets,
        socialSlides: nextSourceAssets,
        socialRenderedAt: changedSlides.size ? new Date().toISOString() : item.socialRenderedAt,
      });
      if (!updated) throw new Error("No se pudo guardar el carrusel");
      committed = true;
      if (this.mediaStorage?.configured) {
        await this.mediaStorage.syncContentAssets(publicationId, [
          ...updated.assets,
          ...(updated.socialSlides ?? []).map((slide) => slide.source),
        ]);
      } else {
        const retained = new Set([
          ...updated.assets.map((asset) => asset.id),
          ...(updated.socialSlides ?? []).map((slide) => slide.source.id),
        ]);
        await this.media.remove(
          [...item.assets, ...oldSlides.map((slide) => slide.source)].filter((asset) => !retained.has(asset.id)),
        );
      }
      return updated;
    } catch (error) {
      if (committed) throw error;
      if (this.mediaStorage?.configured) {
        await Promise.all(
          [...newSources, ...newRendered].map((asset) =>
            this.mediaStorage!.removeAsset(asset.mediaAssetId || asset.id).catch(() => undefined),
          ),
        );
      } else {
        await this.media.remove([...newSources, ...newRendered]);
      }
      throw error;
    }
  }

  async replaceInstagramCarouselImage(
    publicationId: string,
    slideNumber: number,
    input: unknown,
    template: SocialTemplate,
  ): Promise<ContentItem> {
    const parsed = correctedCarouselImageSchema.parse(input);
    const item = await this.required(publicationId);
    if (
      !["carousel", "post", "story"].includes(item.type) ||
      !item.channels.includes("instagram") ||
      item.status !== "draft"
    ) {
      throw new Error("Solo se pueden corregir imágenes de un borrador de Instagram");
    }
    if (item.socialTemplateId !== template.id || item.type !== template.outputType)
      throw new Error("La plantilla no coincide con la publicación");
    if (item.type === "post" && item.assets.length !== 1)
      throw new Error("Un post de Instagram debe tener una sola imagen");
    if (item.type === "story" && item.assets.length !== 1)
      throw new Error("Una historia de Instagram debe tener una sola imagen");
    const index = slideNumber - 1;
    const previous = item.assets[index];
    if (!Number.isInteger(slideNumber) || !previous || previous.mediaType !== "image") {
      throw new Error("El número de lámina no existe en este carrusel");
    }
    const correctionImage = {
      ...parsed.image,
      altText: parsed.image.altText?.trim() || previous.altText,
      credit: parsed.image.credit || previous.credit,
    };
    const sourceSlides = item.socialSlides ?? [];
    if (sourceSlides.length) {
      const slides = sourceSlides.map((slide, sourceIndex) =>
        sourceIndex === index
          ? { image: correctionImage, text: slide.text }
          : { sourceAssetId: slide.source.id, text: slide.text },
      );
      if (item.type === "carousel") {
        return this.updateInstagramCarousel(
          publicationId,
          {
            templateId: template.id,
            title: item.title,
            instagramCopy: item.instagramCopy,
            slides,
            tags: item.tags,
            source: item.source,
            author: item.author,
            photographer: item.photographer,
          },
          template,
        );
      }
      return this.updateInstagramSocialPublication(
        publicationId,
        {
          templateId: template.id,
          type: item.type,
          title: item.title,
          instagramCopy: item.instagramCopy,
          slides,
          tags: item.tags,
          source: item.source,
          author: item.author,
          photographer: item.photographer,
        },
        template,
      );
    }
    const buffer = await this.carouselRenderer.normalizeCorrection(template, correctionImage);
    const replacement = await this.persistCarouselImages(publicationId, [
      { buffer, altText: correctionImage.altText, credit: correctionImage.credit },
    ]);
    try {
      const assets = [...item.assets];
      assets[index] = {
        ...replacement[0]!,
        photoRights: photoRightsSchema.parse(parsed.image.photoRights),
      };
      const updated = await this.store.update(publicationId, {
        assets,
        visualSource: "photograph",
        socialRenderedAt: new Date().toISOString(),
      });
      if (!updated) throw new Error("No se pudo reemplazar la lámina");
      if (this.mediaStorage?.configured)
        await this.mediaStorage.syncContentAssets(publicationId, [
          ...updated.assets,
          ...(updated.socialSlides ?? []).map((slide) => slide.source),
        ]);
      else await this.media.remove([previous]);
      return updated;
    } catch (error) {
      await this.store.update(publicationId, { assets: item.assets }).catch(() => undefined);
      if (this.mediaStorage?.configured)
        await this.mediaStorage
          .syncContentAssets(publicationId, [...item.assets, ...(item.socialSlides ?? []).map((slide) => slide.source)])
          .catch(() => undefined);
      else await this.media.remove(replacement);
      throw error;
    }
  }

  /** Reorders or selects media already attached to an Instagram draft without re-uploading or reclassifying it. */
  async selectInstagramPublicationMedia(publicationId: string, assetIds: readonly string[]): Promise<ContentItem> {
    const item = await this.required(publicationId);
    if (item.status !== "draft" || !item.channels.includes("instagram")) {
      throw new Error("Solo se pueden seleccionar medios de una publicación de Instagram que siga en borrador");
    }
    if (!["carousel", "post", "story"].includes(item.type)) {
      throw new Error("La selección de medios solo está disponible para posts, historias y carruseles de Instagram");
    }
    if (!item.socialRenderedAt || !item.assets.length) {
      throw new Error("El borrador necesita una vista previa visual antes de seleccionar sus medios");
    }
    if ((item.socialSlides?.length ?? 0) > item.assets.length) {
      throw new Error("Los medios y las fuentes del borrador no están alineados; actualizá la pieza antes de editarla");
    }
    const minAssets = item.type === "carousel" ? 2 : 1;
    const maxAssets = item.type === "carousel" ? 9 : 1;
    if (assetIds.length < minAssets || assetIds.length > maxAssets) {
      throw new Error(
        item.type === "carousel"
          ? "Un carrusel de Instagram debe conservar entre dos y nueve láminas"
          : "Un post o una historia de Instagram debe conservar una sola imagen",
      );
    }
    if (new Set(assetIds).size !== assetIds.length) {
      throw new Error("No se puede seleccionar dos veces el mismo medio para una publicación");
    }

    const selectedAssets = assetIds.map((assetId) => {
      const index = item.assets.findIndex((asset) => asset.id === assetId);
      if (index < 0) throw new Error("El medio seleccionado no pertenece a esta publicación");
      return {
        asset: item.assets[index]!,
        slide: item.socialSlides?.[index] ?? { text: "", source: item.assets[index]! },
      };
    });
    const assets = selectedAssets.map(({ asset }) => asset);
    const socialSlides = selectedAssets.map(({ slide }) => slide);
    const unchanged =
      assets.length === item.assets.length &&
      assets.every((asset, index) => asset.id === item.assets[index]!.id) &&
      socialSlides.length === (item.socialSlides?.length ?? 0) &&
      socialSlides.every(
        (slide, index) =>
          slide.text === item.socialSlides![index]!.text && slide.source.id === item.socialSlides![index]!.source.id,
      );
    if (unchanged) return item;

    const updated = await this.store.updateIfStatus(publicationId, "draft", {
      assets,
      socialSlides,
      socialRenderedAt: new Date().toISOString(),
    });
    if (!updated) {
      throw new Error(
        "El borrador cambió de estado mientras seleccionabas los medios. Volvé a cargarlo e intentá de nuevo.",
      );
    }
    return updated;
  }

  /** Compatibility name for existing HTTP callers; generation happens in the agent, not here. */
  async createNoteWithAi(input: unknown, idempotencyScope = "global"): Promise<ContentItem> {
    return this.createAgentNote(input, idempotencyScope);
  }

  async findDuplicates(input: unknown, excludeId?: string): Promise<DuplicateMatch[]> {
    const parsed = contentInputSchema.parse(input);
    return detectDuplicates(parsed, await this.store.list(), excludeId);
  }

  async update(id: string, input: unknown): Promise<ContentItem> {
    const current = await this.required(id);
    const patch = parsePatch(contentInputSchema, input);
    const resulting = { ...current, ...patch } as ContentItem;
    if (
      this.isDailyEditorialCandidate(current) &&
      ["approved", "scheduled"].includes(resulting.status) &&
      !this.hasAcceptedEditorialReview(resulting)
    )
      throw new EditorialReviewError("stale_revision");
    if (current.status === "publishing") {
      if (current.channels.includes("instagram")) throw new InstagramPublicationGuardError("in_progress");
      throw new Error("No se puede editar el contenido mientras se está publicando");
    }
    if (current.status === "published" && patch.scheduledAt !== undefined) {
      throw new Error(
        "La nota ya se publicó; reprogramarla no crea una nueva publicación. Usá el flujo deliberado de recompartir.",
      );
    }
    if (patch.visualSource !== undefined)
      throw new Error("El origen visual solo puede definirlo un flujo editorial del servidor");
    if (patch.requiresRealPhoto !== undefined)
      throw new Error("El requisito de foto real solo puede definirlo o cumplirlo el flujo editorial del servidor");
    if (patch.assets) patch.assets = patch.assets.map(markPhotoRightsPending);
    if ((patch.assets !== undefined || patch.socialSlides !== undefined) && current.visualSource === "brand_graphic")
      patch.visualSource = "photograph";
    if (patch.socialSlides) {
      patch.socialSlides = patch.socialSlides.map((slide) => ({
        ...slide,
        source: markPhotoRightsPending(slide.source),
      }));
    }
    if (patch.title || patch.slug || patch.summary || patch.body || patch.source) {
      const duplicates = detectDuplicates({ ...current, ...patch }, await this.store.list(), id, 0.82);
      if (duplicates.length) throw new DuplicateContentError(duplicates);
    }
    if (patch.status) {
      if (patch.status !== current.status && ["publishing", "published", "failed"].includes(patch.status)) {
        throw new Error("Ese estado es administrado internamente por el publicador");
      }
      if (
        current.requiresRealPhoto &&
        current.channels.includes("instagram") &&
        ["approved", "scheduled"].includes(patch.status)
      ) {
        throw new Error("Este borrador no se puede aprobar ni programar hasta adjuntar una foto real con procedencia");
      }
      assertTransition(current.status, patch.status);
    }
    const resultingStatus = patch.status ?? current.status;
    const resultingSchedule = patch.scheduledAt === undefined ? current.scheduledAt : patch.scheduledAt;
    if (resultingStatus === "scheduled" && !resultingSchedule) {
      throw new Error("El contenido programado necesita fecha y hora");
    }
    const resultingChannels = patch.channels ?? current.channels;
    const changesInstagramPreview =
      patch.title !== undefined ||
      patch.summary !== undefined ||
      patch.body !== undefined ||
      patch.instagramCopy !== undefined ||
      patch.tags !== undefined ||
      patch.source !== undefined ||
      patch.assets !== undefined ||
      patch.socialSlides !== undefined;
    const schedulesInstagram =
      resultingStatus === "scheduled" &&
      resultingSchedule &&
      resultingChannels.includes("instagram") &&
      (current.status !== "scheduled" || patch.scheduledAt !== undefined || changesInstagramPreview);
    if (schedulesInstagram && Date.parse(resultingSchedule) < Date.now() + instagramScheduleNoticeMs) {
      throw new Error("La programación de Instagram necesita al menos una hora de margen desde la última vista previa");
    }
    const updated = await this.store.updateIfStatus(id, current.status, patch);
    if (!updated) {
      const latest = await this.store.get(id);
      if (!latest) throw new Error("Contenido no encontrado");
      if (latest.status === "publishing" && latest.channels.includes("instagram")) {
        throw new InstagramPublicationGuardError("in_progress");
      }
      throw new Error("El contenido cambió mientras lo editabas. Volvé a cargarlo antes de guardar.");
    }
    return updated;
  }

  /** Renders an existing Instagram-only draft in place; never creates or advances a publication. */
  async prepareExistingInstagramDraft(
    id: string,
    template: SocialTemplate,
    data: Record<string, string>,
    expectedUpdatedAt: string,
  ): Promise<ContentItem> {
    const current = await this.required(id);
    if (current.socialRenderedAt) {
      const exactReplay =
        current.socialTemplateId === template.id &&
        JSON.stringify(current.socialTemplateData ?? {}) === JSON.stringify(data) &&
        current.socialRenderExpectedUpdatedAt === expectedUpdatedAt;
      if (exactReplay) return current;
      if (current.socialRenderSourceFingerprint === instagramDraftSourceFingerprint(current)) {
        throw new EditorialReviewError(
          expectedUpdatedAt === current.socialRenderExpectedUpdatedAt ? "conflict" : "stale_revision",
        );
      }
    }
    if (
      current.status !== "draft" ||
      current.channels.length !== 1 ||
      current.channels[0] !== "instagram" ||
      current.remoteIds.instagram ||
      current.publishedMediaId ||
      current.containerId
    )
      throw new EditorialReviewError("not_reviewable");
    if (current.updatedAt !== expectedUpdatedAt) throw new EditorialReviewError("stale_revision");
    if (
      template.status !== "published" ||
      !template.channels.includes("instagram") ||
      !["post", "carousel"].includes(template.outputType) ||
      template.artworkSvg ||
      !template.slides.length
    )
      throw new Error("Elegí una plantilla publicada de feed que use la foto real del borrador");
    const sourceAssets = (current.socialSlides?.map((slide) => slide.source) ?? current.assets).filter(
      (asset) => asset.mediaType === "image",
    );
    const requiredUses: readonly string[] = ["instagram", "commercial", "adaptation", "platform_sublicense"];
    if (
      !sourceAssets.length ||
      sourceAssets.some(
        (asset) =>
          !isHttpsUrl(asset.url) ||
          !asset.credit.trim() ||
          !asset.photoRights ||
          !isHttpsUrl(asset.photoRights.sourceUrl) ||
          !isHttpsUrl(asset.photoRights.evidenceUrl) ||
          !isHttpsUrl(asset.photoRights.licenseUrl) ||
          !isHttpsUrl(asset.photoRights.termsUrl) ||
          requiredUses.some(
            (use) => !asset.photoRights!.allowedUses.includes(use as (typeof asset.photoRights.allowedUses)[number]),
          ),
      )
    )
      throw new Error("El borrador necesita foto pública, crédito y trazabilidad completa antes de generar el preview");
    for (const field of template.fields) {
      const value = data[field.key]?.trim() ?? "";
      if (field.required && !value) throw new Error(`Completá el campo «${field.label}» de la plantilla`);
      if (value.length > field.maxLength)
        throw new Error(`El campo «${field.label}» supera ${field.maxLength} caracteres`);
    }
    if (Object.keys(data).some((key) => !template.fields.some((field) => field.key === key)))
      throw new Error("El preview contiene campos que no existen en la plantilla");
    const rendered = await this.templateRenderer.render(
      template,
      current.socialSlides?.length ? { ...current, assets: sourceAssets } : current,
      data,
    );
    if (current.updatedAt !== expectedUpdatedAt) throw new EditorialReviewError("stale_revision");
    if (rendered.length !== template.slides.length) throw new Error("La plantilla no renderizó todas sus láminas");
    const toPersist = await Promise.all(
      rendered.map(async (image, index) => {
        const source = sourceAssets[index % sourceAssets.length]!;
        return {
          ...image,
          buffer: await sharp(image.buffer).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer(),
          altText: `[Plantilla:${template.slug}] ${image.altText}`,
          credit: source.credit,
          photoRights: source.photoRights,
        };
      }),
    );
    const assets = await this.persistCarouselImages(id, toPersist, "jpeg");
    const socialSlides = rendered.map((_, index) => {
      const source = sourceAssets[index % sourceAssets.length]!;
      const slide = template.slides[index]!;
      return {
        text: [data[slide.titleField], slide.bodyField ? data[slide.bodyField] : ""].filter(Boolean).join("\n"),
        source,
      };
    });
    const latest = await this.required(id);
    if (latest.updatedAt !== expectedUpdatedAt || latest.status !== "draft") {
      if (this.mediaStorage?.configured)
        await this.mediaStorage
          .syncContentAssets(id, [...latest.assets, ...(latest.socialSlides ?? []).map((slide) => slide.source)])
          .catch(() => undefined);
      else await this.media.remove(assets).catch(() => undefined);
      throw new EditorialReviewError("stale_revision");
    }
    const updated = await this.store.updateIfStatus(
      id,
      "draft",
      {
        type: template.outputType,
        assets,
        socialSlides,
        editorialAiReview: undefined,
        socialTemplateId: template.id,
        socialTemplateVersion: template.templateVersion,
        socialTemplateData: data,
        socialRenderedAt: new Date().toISOString(),
        socialRenderExpectedUpdatedAt: expectedUpdatedAt,
        socialRenderSourceFingerprint: instagramDraftSourceFingerprint(current),
        visualSource: "photograph",
      },
      expectedUpdatedAt,
    );
    if (!updated) {
      const latest = await this.required(id);
      if (this.mediaStorage?.configured) {
        await Promise.all(
          assets
            .map((asset) => asset.mediaAssetId || asset.id)
            .filter(Boolean)
            .map((assetId) => this.mediaStorage!.removeAsset(assetId).catch(() => undefined)),
        );
        await this.mediaStorage.syncContentAssets(id, [
          ...latest.assets,
          ...(latest.socialSlides ?? []).map((slide) => slide.source),
        ]);
      } else {
        await this.media.remove(assets);
      }
      throw new EditorialReviewError("stale_revision");
    }
    if (this.mediaStorage?.configured)
      await this.mediaStorage.syncContentAssets(id, [...updated.assets, ...socialSlides.map((slide) => slide.source)]);
    return updated;
  }

  /** Enlists the same previewed draft in one explicit daily or extra review lane. */
  async admitExistingDraftToEditorialReview(input: {
    id: string;
    day: string;
    dayType: "normal" | "extra";
    expectedUpdatedAt: string;
  }): Promise<ContentItem> {
    if (process.env.EDITORIAL_AI_REVIEW_ENABLED !== "true") throw new EditorialReviewError("disabled");
    const parsedDay = new Date(`${input.day}T00:00:00.000Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(input.day) ||
      !Number.isFinite(parsedDay.getTime()) ||
      parsedDay.toISOString().slice(0, 10) !== input.day
    )
      throw new Error("La fecha de revisión debe usar YYYY-MM-DD con una fecha válida");
    const current = await this.required(input.id);
    const hash = createHash("sha256").update(current.id).digest("hex").slice(0, 12);
    const key =
      input.dayType === "normal"
        ? `weekly-news:${input.day}:feed-review-${hash}`
        : `editorial-extra:${input.day}:feed-${hash}`;
    if (current.editorialLaneKey === key || (!current.editorialLaneKey && current.idempotencyKey === key))
      return current;
    if (current.editorialLaneKey || isNativeEditorialKey(current.idempotencyKey))
      throw new EditorialReviewError("conflict");
    if (current.updatedAt !== input.expectedUpdatedAt) throw new EditorialReviewError("stale_revision");
    if (
      current.status !== "draft" ||
      current.type === "story" ||
      current.channels.length !== 1 ||
      current.channels[0] !== "instagram" ||
      !current.socialRenderedAt ||
      !publicationRevisionFor(current) ||
      current.remoteIds.instagram ||
      current.containerId ||
      current.publishedMediaId
    )
      throw new EditorialReviewError("not_reviewable");
    const duplicates = detectDuplicates(current, await this.store.list(), current.id, 0.72);
    if (duplicates.length) throw new DuplicateContentError(duplicates);
    if (input.dayType === "normal") {
      const items = await this.store.list();
      const mainCandidateExists = items.some(
        (item) =>
          item.id !== current.id &&
          ([
            `weekly-news:${input.day}`,
            `weekly-news:${input.day}:feed-0915`,
            `weekly-news:${input.day}:feed-1415`,
          ].includes(editorialLaneKeyFor(item) ?? "") ||
            new RegExp(`^weekly-news:${input.day}:feed-review-[a-f0-9]{12}$`).test(editorialLaneKeyFor(item) ?? "")) &&
          item.editorialMetadata?.dayType !== "extra",
      );
      if (mainCandidateExists || regularFeedOccupant(items, input.day)) throw new EditorialReviewError("conflict");
    }
    const updated = await this.store.updateIfStatus(
      current.id,
      "draft",
      {
        editorialLaneKey: key,
        editorialMetadata: { ...current.editorialMetadata, dayType: input.dayType },
      },
      input.expectedUpdatedAt,
    );
    if (!updated) throw new EditorialReviewError("stale_revision");
    return updated;
  }

  async searchPhotoCandidates(query: string, limit = 10) {
    return this.openverse.search(query, limit);
  }

  async downloadOpenversePhoto(candidate: Awaited<ReturnType<OpenverseClient["search"]>>[number]) {
    return this.openverse.download(candidate);
  }

  async reviewInstagramPhoto(
    publicationId: string,
    slideNumber: number,
    reviewerId: string,
    decision: "approved" | "rejected",
    relevanceNotes: string,
    isAuthenticPhotoVerified = false,
    contextVerified = false,
    isLicenseVerified = false,
    options: { reviewerKind?: "human" | "ai"; expectedUpdatedAt?: string; idempotencyKey?: string } = {},
  ): Promise<ContentItem> {
    const item = await this.required(publicationId);
    if (options.expectedUpdatedAt && item.updatedAt !== options.expectedUpdatedAt)
      throw new EditorialReviewError("stale_revision");
    if (
      item.status !== "draft" &&
      item.status !== "review" &&
      item.status !== "approved" &&
      item.status !== "scheduled" &&
      item.status !== "failed"
    ) {
      throw new Error("Solo se pueden revisar derechos antes de publicar la pieza");
    }
    const slides = [...(item.socialSlides ?? [])];
    const slideIndex = slideNumber - 1;
    const sources = slides.map((slide) => slide.source);
    const source = sources[slideIndex] ?? item.assets[slideIndex];
    if (!Number.isInteger(slideNumber) || slideIndex < 0 || !source) {
      throw new Error("La lámina solicitada no tiene una foto fuente");
    }
    const rights = source.photoRights;
    if (!rights) throw new Error("La foto no tiene trazabilidad de derechos completa");
    if (Date.parse(rights.evidenceCheckedAt) > Date.now()) {
      throw new Error("La fecha de verificación de derechos no puede estar en el futuro");
    }
    if (decision === "approved") {
      if (!isAuthenticPhotoVerified)
        throw new Error("El revisor debe confirmar que es una fotografía real y no una imagen sintética");
      if (!contextVerified) throw new Error("El revisor debe confirmar la pertinencia temática y temporal de la foto");
      const requiredUses: readonly string[] = ["instagram", "commercial", "adaptation", "platform_sublicense"];
      if (requiredUses.some((use) => !rights.allowedUses.includes(use as (typeof rights.allowedUses)[number]))) {
        throw new Error(
          "La licencia debe permitir uso comercial, edición, publicación en Instagram y sublicencia técnica a Meta",
        );
      }
      if (!isLicenseVerified)
        throw new Error("El revisor debe comprobar los términos de la licencia o permiso de la foto");
      if (!source.credit.trim()) throw new Error("La publicación debe incluir el crédito público de la fotografía");
      const restrictiveLicense = /(?:by-)?nc|(?:by-)?nd/i.test(rights.license);
      if (
        restrictiveLicense &&
        !["written_permission", "owned_work", "collaborator_release"].includes(rights.permissionType)
      ) {
        throw new Error("Una licencia no comercial o sin obras derivadas requiere permiso independiente documentado");
      }
      if (relevanceNotes.trim().length < 20) {
        throw new Error("La revisión debe explicar por qué la foto corresponde al contenido y su contexto temporal");
      }
      if (/distint[oa]|no corresponde|no coincide|irrelevante|otro evento/i.test(relevanceNotes)) {
        throw new Error("La revisión indica que la foto no corresponde al contenido");
      }
      const terms = (value: string) =>
        value
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .match(/[a-z0-9]{4,}/g) ?? [];
      const contextTerms = new Set(terms(rights.subjectContext));
      const editorialTerms = new Set(terms(`${item.title} ${item.summary} ${item.body} ${item.tags.join(" ")}`));
      if (![...contextTerms].some((term) => editorialTerms.has(term))) {
        throw new Error(
          "El tema declarado de la foto no coincide con el título, resumen, cuerpo o etiquetas de la publicación",
        );
      }
      if (rights.contextType === "event_current" && !rights.eventDate) {
        throw new Error("No se puede aprobar una foto de evento actual sin fecha comprobada");
      }
      if (rights.contextType === "event_archive" && /evento actual|hoy|anoche|en vivo/i.test(relevanceNotes)) {
        throw new Error("Una foto de archivo no puede aprobarse como evidencia de un evento actual");
      }
      if (
        rights.contextType === "event_archive" &&
        /hoy|anoche|esta noche|en vivo|en el show/i.test(
          `${item.title} ${item.summary} ${item.body} ${item.instagramCopy}`,
        )
      ) {
        throw new Error("El copy presenta el contenido como actual y no puede usar una foto de archivo");
      }
    }
    const photoRights = {
      ...rights,
      documentaryPhotograph: decision === "approved" && isAuthenticPhotoVerified,
      review: {
        status: decision,
        reviewedBy: reviewerId,
        reviewerKind: options.reviewerKind ?? "human",
        ...(options.idempotencyKey ? { idempotencyKey: idempotencyKeySchema.parse(options.idempotencyKey) } : {}),
        reviewedAt: new Date().toISOString(),
        relevanceNotes: relevanceNotes.trim(),
        isAuthenticPhotoVerified,
        contextVerified,
        isLicenseVerified,
      },
    };
    const patch = slides[slideIndex]
      ? {
          socialSlides: slides.map((entry, index) =>
            index === slideIndex ? { ...entry, source: { ...entry.source, photoRights } } : entry,
          ),
        }
      : { assets: item.assets.map((asset, index) => (index === slideIndex ? { ...asset, photoRights } : asset)) };
    const updated = options.expectedUpdatedAt
      ? await this.store.updateIfStatus(item.id, item.status, patch, options.expectedUpdatedAt)
      : await this.store.update(item.id, patch);
    if (!updated) throw new Error("No se pudo registrar la revisión de derechos de la foto");
    return updated;
  }

  async reviewInstagramPhotoAsAi(input: {
    publicationId: string;
    slideNumber: number;
    reviewerId: string;
    decision: "approved" | "rejected";
    relevanceNotes: string;
    isAuthenticPhotoVerified: boolean;
    contextVerified: boolean;
    isLicenseVerified: boolean;
    expectedUpdatedAt: string;
    idempotencyKey: string;
  }): Promise<ContentItem> {
    if (process.env.EDITORIAL_AI_REVIEW_ENABLED !== "true") throw new EditorialReviewError("disabled");
    const key = idempotencyKeySchema.parse(input.idempotencyKey);
    const current = await this.required(input.publicationId);
    const sources = current.socialSlides?.map((slide) => slide.source) ?? current.assets;
    const photo = sources[input.slideNumber - 1];
    const previous = photo?.photoRights?.review;
    const reviewerId = `ai:${input.reviewerId}`;
    if (previous?.idempotencyKey === key) {
      if (
        previous.reviewedBy === reviewerId &&
        previous.reviewerKind === "ai" &&
        previous.status === input.decision &&
        previous.relevanceNotes === input.relevanceNotes.trim() &&
        previous.isAuthenticPhotoVerified === input.isAuthenticPhotoVerified &&
        previous.contextVerified === input.contextVerified &&
        previous.isLicenseVerified === input.isLicenseVerified
      )
        return current;
      throw new EditorialReviewError("conflict");
    }
    if (previous?.status === "approved" || previous?.status === "rejected") throw new EditorialReviewError("conflict");
    if (current.updatedAt !== input.expectedUpdatedAt) throw new EditorialReviewError("stale_revision");
    return this.reviewInstagramPhoto(
      input.publicationId,
      input.slideNumber,
      reviewerId,
      input.decision,
      input.relevanceNotes,
      input.isAuthenticPhotoVerified,
      input.contextVerified,
      input.isLicenseVerified,
      { reviewerKind: "ai", expectedUpdatedAt: input.expectedUpdatedAt, idempotencyKey: key },
    );
  }

  async discardDraft(id: string): Promise<boolean> {
    const item = await this.required(id);
    if (item.status !== "draft" && item.status !== "idea") {
      throw new Error("Solo se pueden descartar borradores o ideas");
    }
    const removed = await this.store.remove(id);
    if (!removed) return false;
    if (this.mediaStorage?.configured) {
      await this.mediaStorage.syncContentAssets(id, []);
    } else {
      await this.media.remove([...item.assets, ...(item.socialSlides ?? []).map((slide) => slide.source)]);
    }
    return true;
  }

  async generate(id: string, kind: GenerationKind, extraInstructions = ""): Promise<ContentItem> {
    const current = await this.required(id);
    const all = await this.store.list();
    const terms = `${current.title} ${current.summary} ${current.tags.join(" ")}`
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 2);
    const context = all
      .filter((candidate) => candidate.id !== id)
      .map((candidate) => ({
        candidate,
        score: terms.reduce(
          (score, term) =>
            score +
            (`${candidate.title} ${candidate.summary} ${candidate.tags.join(" ")}`.toLowerCase().includes(term)
              ? 1
              : 0),
          0,
        ),
      }))
      .sort((a, b) => b.score - a.score || b.candidate.updatedAt.localeCompare(a.candidate.updatedAt))
      .slice(0, 5)
      .map(({ candidate }) => candidate);
    const generated = await this.ai.generate(current, kind, extraInstructions, context);
    const allowed: ContentPatch = {
      title: generated.title,
      summary: generated.summary,
      body: generated.body,
      instagramCopy: generated.instagramCopy,
      facebookCopy: generated.facebookCopy,
      tags: generated.tags,
    };
    Object.keys(allowed).forEach(
      (key) => allowed[key as keyof ContentPatch] === undefined && delete allowed[key as keyof ContentPatch],
    );
    const updated = await this.store.update(id, allowed);
    if (!updated) throw new Error("Contenido no encontrado");
    return updated;
  }

  async search(query: string, status?: ContentStatus): Promise<ContentItem[]> {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return this.store.list(status);
    const terms = normalized.split(/\s+/).filter(Boolean);
    return (await this.store.list(status)).filter((item) => {
      const haystack =
        `${item.title} ${item.summary} ${item.body} ${item.tags.join(" ")} ${item.source} ${item.author}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  async publish(id: string, dryRun = false): Promise<ContentItem> {
    return this.publishContent(id, dryRun, false);
  }

  /** Publish only the server-generated daily editorial item with documented image permissions. */
  async publishDailyEditorial(id: string, day: string): Promise<ContentItem> {
    let item = await this.required(id);
    if (
      (![
        `weekly-news:${day}`,
        `weekly-news:${day}:feed-0900`,
        `weekly-news:${day}:feed-0915`,
        `weekly-news:${day}:feed-1415`,
      ].includes(item.idempotencyKey ?? "") &&
        !new RegExp(`^weekly-news:${day}:feed-review-[a-f0-9]{12}$`).test(editorialLaneKeyFor(item) ?? "")) ||
      item.channels.length !== 1 ||
      item.channels[0] !== "instagram" ||
      !item.socialRenderedAt ||
      !hasVerifiedDailyOriginalVisual(item) ||
      !item.instagramCopy.trim() ||
      isPreparationOnlyStory(item.title) ||
      item.id === "5edfebea-7d54-440a-8189-12f36f5974d7"
    ) {
      throw new Error(
        "La pieza diaria necesita una foto o afiche original verificable; una gráfica de texto no alcanza",
      );
    }
    if (!instagramPhotoRightsReadiness(item).ready) throw new EditorialReviewError("photo_rights_pending");
    if (!this.hasAcceptedEditorialReview(item)) return item;
    if (
      item.status === "published" ||
      item.status === "publishing" ||
      item.instagramPublicationState === "uncertain" ||
      item.instagramPublicationState === "attempting" ||
      item.remoteIds.instagram ||
      item.publishedMediaId
    )
      return item;
    if (item.status === "draft") item = await this.update(id, { status: "review" });
    if (item.status === "review") item = await this.update(id, { status: "approved" });
    if (item.status !== "approved") return item;
    return this.publish(id);
  }

  private hasAcceptedEditorialReview(item: ContentItem) {
    const revision = publicationRevisionFor(item);
    return Boolean(
      revision && item.editorialAiReview?.decision === "accepted" && item.editorialAiReview.revision === revision,
    );
  }

  private isDailyEditorialCandidate(item: ContentItem) {
    return /^(?:weekly-news:\d{4}-\d{2}-\d{2}(?::feed-(?:0915|1415|review-[a-f0-9]{12}))?|daily-news-story:\d{4}-\d{2}-\d{2}(?::(?:slot-[1-3]|teaser))?|editorial-extra:\d{4}-\d{2}-\d{2}:feed-[a-f0-9]{12})$/.test(
      editorialLaneKeyFor(item) ?? "",
    );
  }

  async listDailyEditorialReviewQueue(limit = 50, type?: "feed" | "story") {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const candidates = (await this.store.list())
      .filter((item) => this.isDailyEditorialCandidate(item))
      .filter((item) => (type === "story" ? item.type === "story" : type === "feed" ? item.type !== "story" : true))
      .map((item) => ({ item, revision: publicationRevisionFor(item) }))
      .filter(({ item, revision }) => Boolean(revision) && ["draft", "approved"].includes(item.status))
      .sort((a, b) => b.item.updatedAt.localeCompare(a.item.updatedAt))
      .slice(0, safeLimit);
    return candidates.map(({ item, revision }) => ({
      id: item.id,
      status: item.status,
      type: item.type,
      title: item.title,
      summary: item.summary,
      body: item.body,
      instagramCopy: item.instagramCopy,
      source: item.source,
      tags: item.tags,
      editorialMetadata: item.editorialMetadata ?? null,
      idempotencyKey: editorialLaneKeyFor(item),
      template: { id: item.socialTemplateId, version: item.socialTemplateVersion, data: item.socialTemplateData },
      assets: item.assets.map(({ id, url, altText, credit, mediaType, photoRights }) => ({
        id,
        url,
        altText,
        credit,
        mediaType,
        photoRights,
      })),
      sourceSlides: item.socialSlides?.map(({ text, source }) => ({ text, source })) ?? [],
      photoRightsReady: instagramPhotoRightsReadiness(item).ready,
      revision,
      currentReview: item.editorialAiReview
        ? {
            decision: item.editorialAiReview.decision,
            revision: item.editorialAiReview.revision,
            reason: item.editorialAiReview.reason,
            reviewedAt: item.editorialAiReview.reviewedAt,
            isCurrent: item.editorialAiReview.revision === revision,
          }
        : null,
    }));
  }

  async reviewDailyEditorialCandidate(input: {
    id: string;
    expectedRevision: string;
    decision: "accepted" | "rejected";
    reason: string;
    reviewerId: string;
    idempotencyKey: string;
  }) {
    if (process.env.EDITORIAL_AI_REVIEW_ENABLED !== "true") throw new EditorialReviewError("disabled");
    const reason = input.reason.trim();
    const idempotencyKey = idempotencyKeySchema.parse(input.idempotencyKey);
    const current = await this.required(input.id);
    if (
      !this.isDailyEditorialCandidate(current) ||
      !publicationRevisionFor(current) ||
      reason.length < 10 ||
      reason.length > 1000
    )
      throw new EditorialReviewError("not_reviewable");
    if (input.expectedRevision !== publicationRevisionFor(current)) throw new EditorialReviewError("stale_revision");
    if (input.decision === "accepted" && !instagramPhotoRightsReadiness(current).ready)
      throw new EditorialReviewError("photo_rights_pending");
    const result = await this.store.recordEditorialAiReview({
      id: input.id,
      expectedRevision: input.expectedRevision,
      decision: input.decision,
      reason,
      reviewerId: input.reviewerId,
      idempotencyKey,
      reviewedAt: new Date().toISOString(),
    });
    if (result.status === "stale") throw new EditorialReviewError("stale_revision");
    if (result.status === "conflict" || !result.item) throw new EditorialReviewError("conflict");
    return result.item;
  }

  async publishDailyEditorialStory(id: string, day: string): Promise<ContentItem> {
    let item = await this.required(id);
    if (
      !new RegExp(`^daily-news-story:${day}(?::(?:slot-[1-3]|teaser))?$`).test(item.idempotencyKey ?? "") ||
      item.type !== "story" ||
      item.channels.length !== 1 ||
      item.channels[0] !== "instagram" ||
      !item.socialTemplateId ||
      !item.socialRenderedAt ||
      item.assets.length !== 1 ||
      !item.instagramCopy.trim()
    )
      throw new EditorialReviewError("not_reviewable");
    if (!this.hasAcceptedEditorialReview(item)) return item;
    if (
      item.status === "published" ||
      item.status === "publishing" ||
      item.instagramPublicationState === "uncertain" ||
      item.instagramPublicationState === "attempting" ||
      item.remoteIds.instagram ||
      item.publishedMediaId
    )
      return item;
    if (item.status === "draft") item = await this.update(id, { status: "review" });
    if (item.status === "review") item = await this.update(id, { status: "approved" });
    if (item.status !== "approved") return item;
    return this.publish(id);
  }

  /** Reset only the known preflight failure caused by the legacy rendered-story asset filter. */
  async recoverLegacyRenderedStoryPublicationFailure(id: string, expectedRevision: string): Promise<ContentItem> {
    const current = await this.required(id);
    const currentRevision = publicationRevisionFor(current);
    const safeStory =
      current.status === "failed" &&
      current.type === "story" &&
      current.channels.length === 1 &&
      current.channels[0] === "instagram" &&
      Boolean(current.socialTemplateId && current.socialRenderedAt) &&
      current.assets.length === 1 &&
      isHttpsUrl(current.assets[0]?.url) &&
      current.lastError === legacyRenderedStoryMediaError &&
      !current.containerId &&
      !current.publishedMediaId &&
      !current.remoteIds.instagram &&
      current.instagramPublicationState !== "attempting" &&
      current.instagramPublicationState !== "uncertain" &&
      current.instagramPublicationState !== "published";
    if (!safeStory) throw new Error("La falla no coincide con la recuperación segura de Story renderizada");
    if (!currentRevision || currentRevision !== expectedRevision) throw new EditorialReviewError("stale_revision");

    const recovered = await this.store.updateIfStatus(id, "failed", {
      status: "draft",
      scheduledAt: null,
      lastError: null,
      attempts: 0,
      nextAttemptAt: null,
      containerId: null,
      publishedMediaId: null,
      instagramPublicationState: null,
    });
    if (!recovered) throw new Error("La nota cambió mientras se recuperaba; consultá su estado antes de reintentar");
    return recovered;
  }

  async dailyEditorialReviewCandidates(day: string) {
    return (await this.store.list())
      .filter(
        (item) =>
          ([`weekly-news:${day}`, `weekly-news:${day}:feed-0915`, `weekly-news:${day}:feed-1415`].includes(
            item.idempotencyKey ?? "",
          ) ||
            new RegExp(`^weekly-news:${day}:feed-review-[a-f0-9]{12}$`).test(editorialLaneKeyFor(item) ?? "") ||
            new RegExp(`^daily-news-story:${day}(?::(?:slot-[1-3]|teaser))?$`).test(item.idempotencyKey ?? "")) &&
          this.hasAcceptedEditorialReview(item),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async dailyInstagramOccupant(day: string): Promise<ContentItem | undefined> {
    return regularFeedOccupant(await this.store.list(), day);
  }

  async publishInstagramOnAdminDecision(id: string, extraReason?: string): Promise<ContentItem> {
    return this.publishContent(id, false, true, extraReason);
  }

  /** Explicitly schedules a second, distinct editorial item without publishing it. */
  async scheduleInstagramEditorialExtra(id: string, scheduledAt: string, reason: string): Promise<ContentItem> {
    const current = await this.required(id);
    if (this.isDailyEditorialCandidate(current) && !this.hasAcceptedEditorialReview(current))
      throw new EditorialReviewError("not_reviewable");
    if (this.isDailyEditorialCandidate(current) && !instagramPhotoRightsReadiness(current).ready)
      throw new EditorialReviewError("photo_rights_pending");
    const trimmedReason = reason.trim();
    if (current.instagramDailyExtraReason) {
      if (current.status === "scheduled" && current.scheduledAt === scheduledAt) return current;
      throw new Error("La clave de la pieza ya está asociada a otra programación extra");
    }
    const when = Date.parse(scheduledAt);
    if (trimmedReason.length < 10 || trimmedReason.length > 500)
      throw new Error("El motivo editorial debe tener entre 10 y 500 caracteres");
    if (!Number.isFinite(when) || when < Date.now() + instagramScheduleNoticeMs)
      throw new Error("La programación extra de Instagram necesita al menos una hora de margen");
    if (current.channels.length !== 1 || current.channels[0] !== "instagram" || current.type === "story")
      throw new Error("La pieza extra debe ser una publicación del feed destinada únicamente a Instagram");
    if (current.status !== "approved" && current.status !== "scheduled")
      throw new Error("La pieza extra debe estar aprobada o ya programada");
    if (
      !current.assets.length ||
      !current.instagramCopy.trim() ||
      current.requiresRealPhoto ||
      isPreparationOnlyStory(current.title)
    )
      throw new Error("La pieza extra necesita contenido editorial completo y una imagen real verificable");
    const duplicate = detectDuplicates(current, await this.store.list(), current.id, 0.72);
    if (duplicate.length) throw new DuplicateContentError(duplicate);
    const whenDay = argentinaFeedDay(new Date(when));
    const policyMax = Number(process.env.INSTAGRAM_DAILY_MAX_POSTS ?? 2);
    const policySpacingHours = Number(process.env.INSTAGRAM_DAILY_MIN_SPACING_HOURS ?? 3);
    if (
      !Number.isInteger(policyMax) ||
      policyMax < 1 ||
      policyMax > 2 ||
      !Number.isFinite(policySpacingHours) ||
      policySpacingHours < 0 ||
      policySpacingHours > 24
    )
      throw new Error("La pauta diaria configurada no es válida");
    const sameDay = (await this.store.list()).filter(
      (item) =>
        isInstagramFeed(item) &&
        argentinaFeedDay(item.scheduledAt ?? item.publishedAt ?? item.updatedAt) === whenDay &&
        (item.status === "scheduled" ||
          item.status === "published" ||
          item.instagramPublicationState === "attempting" ||
          item.instagramPublicationState === "uncertain"),
    );
    if (sameDay.length >= policyMax)
      throw new Error(`La pauta diaria permite como máximo ${policyMax} publicaciones de Instagram`);
    if (sameDay.some((item) => item.instagramDailyExtraReason && item.status === "scheduled"))
      throw new Error("Ya hay una pieza extra programada para ese día");
    if (
      sameDay.some(
        (item) =>
          Math.abs(Date.parse(item.scheduledAt ?? item.publishedAt ?? item.updatedAt) - when) <
          policySpacingHours * 60 * 60 * 1000,
      )
    )
      throw new Error(`La pieza extra debe separarse al menos ${policySpacingHours} horas de la otra publicación`);
    const normalizedSchedule = new Date(when).toISOString();
    if (!(await this.store.claimInstagramDailyExtraQuota(whenDay!, id, normalizedSchedule)))
      throw new Error("Ya existe otra publicación extra reservada para ese día");
    try {
      const marked = await this.store.updateIfStatus(id, current.status, {
        status: "scheduled",
        scheduledAt: normalizedSchedule,
        instagramDailyExtraReason: trimmedReason,
        instagramDailyExtraMax: policyMax,
        instagramDailyExtraSpacingHours: policySpacingHours,
        editorialMetadata: { ...current.editorialMetadata, dayType: "extra" },
      } as ContentPatch);
      if (!marked) {
        const latest = await this.required(id);
        if (latest.instagramDailyExtraReason && latest.scheduledAt === normalizedSchedule) return latest;
        throw new Error("La programación cambió concurrentemente; verificá su estado antes de reintentar");
      }
      return marked;
    } catch (error) {
      await this.store.releaseInstagramDailyExtraQuota(whenDay!, id);
      throw error;
    }
  }

  private async publishContent(
    id: string,
    dryRun: boolean,
    hasAdminDecision: boolean,
    extraReason?: string,
  ): Promise<ContentItem> {
    if (
      extraReason !== undefined &&
      (!hasAdminDecision || extraReason.trim().length < 10 || extraReason.trim().length > 500)
    )
      throw new Error("Un extra requiere autorización administrativa y un motivo de 10 a 500 caracteres");
    const current = await this.required(id);
    if (this.isDailyEditorialCandidate(current) && !this.hasAcceptedEditorialReview(current))
      throw new EditorialReviewError("not_reviewable");
    if (this.isDailyEditorialCandidate(current) && !instagramPhotoRightsReadiness(current).ready)
      throw new EditorialReviewError("photo_rights_pending");
    if (current.status === "published" && current.channels.includes("instagram") && current.remoteIds.instagram) {
      throw new InstagramPublicationGuardError("already_published");
    }
    if (
      current.instagramPublicationState === "uncertain" ||
      current.instagramPublicationState === "attempting" ||
      (current.channels.includes("instagram") && current.containerId && !current.instagramPublicationState)
    ) {
      throw new InstagramPublicationGuardError("uncertain");
    }
    if (
      (current.instagramPublicationState === "published" || current.remoteIds.instagram) &&
      current.status !== "published"
    ) {
      throw new InstagramPublicationGuardError("already_published");
    }
    if (current.requiresRealPhoto && current.channels.includes("instagram")) {
      throw new Error(
        "Instagram requiere una foto real, afiche oficial o tapa con procedencia antes de aprobar este borrador",
      );
    }
    if (hasAdminDecision) {
      if (current.channels.length !== 1 || current.channels[0] !== "instagram") {
        throw new Error("La decisión manual admite únicamente piezas destinadas a Instagram");
      }
      if (current.containerId || current.publishedMediaId || current.remoteIds.instagram) {
        throw new Error("Ya existe un intento de Instagram. Confirmá su resultado antes de volver a enviar");
      }
      if (!current.assets.length) throw new Error("Instagram requiere al menos una imagen con URL pública");
    }
    if (!["approved", "scheduled", "failed"].includes(current.status)) {
      throw new Error("Solo se puede publicar contenido aprobado, programado o fallido");
    }
    if (!current.channels.length) throw new Error("Seleccioná al menos un canal antes de publicar");
    if (dryRun) {
      await this.publisher.publish(current, true);
      return current;
    }
    const claimed = await this.store.claimForPublishing(id, extraReason?.trim());
    if (!claimed) {
      const latest = await this.required(id);
      if (latest.status === "published" && latest.remoteIds.instagram) {
        throw new InstagramPublicationGuardError("already_published");
      }
      if (
        latest.instagramPublicationState === "uncertain" ||
        latest.instagramPublicationState === "attempting" ||
        (latest.channels.includes("instagram") && latest.containerId && !latest.instagramPublicationState)
      ) {
        throw new InstagramPublicationGuardError("uncertain");
      }
      if (latest.instagramPublicationState === "published" || latest.remoteIds.instagram) {
        throw new InstagramPublicationGuardError("already_published");
      }
      if (latest.status === "publishing") throw new InstagramPublicationGuardError("in_progress");
      throw new Error("La publicación ya está en proceso o no se puede reclamar");
    }
    const quotaDay =
      isInstagramFeed(claimed) && !claimed.instagramDailyExtraReason ? argentinaFeedDay(new Date()) : undefined;
    if (quotaDay) {
      try {
        if (!(await this.store.claimInstagramDailyQuota(quotaDay, id))) throw new InstagramDailyQuotaError();
      } catch (error) {
        await this.store.updateIfStatus(id, "publishing", { status: current.status });
        throw error;
      }
    }
    try {
      const remote = await this.publisher.publish(
        claimed,
        dryRun,
        async (containerId) => {
          await this.store.update(id, { containerId, lastError: null });
        },
        async () => {
          const marked = await this.store.markInstagramPublishAttempt(id);
          if (!marked) throw new Error("No se pudo reservar el envío de Instagram; no se llamó a Meta");
        },
        async (mediaId) => {
          await this.store.recordInstagramPublishSuccess(id, mediaId);
        },
      );
      const remoteIds = Object.fromEntries(
        Object.entries(remote).filter(([key]) => key === "instagram" || key === "facebook"),
      ) as ContentItem["remoteIds"];
      const attempts = (claimed.attempts ?? 0) + 1;
      const updated = await this.store.update(id, {
        status: "published",
        remoteIds: {
          ...claimed.remoteIds,
          ...remoteIds,
          ...(claimed.channels.includes("website") ? { website: claimed.slug } : {}),
        },
        publishedAt: new Date().toISOString(),
        attempts,
        nextAttemptAt: null,
        publishedMediaId: remote.instagram ?? remote.facebook ?? null,
        lastError: null,
      });
      if (!updated) throw new Error("Contenido no encontrado luego de publicar");
      return updated;
    } catch (error) {
      const attempts = (claimed.attempts ?? 0) + 1;
      const message = (error as Error).message;
      const latest = await this.store.get(id);
      const instagramState = latest?.instagramPublicationState;
      const outcomeUnsafe = instagramState === "attempting" || instagramState === "published";
      if (instagramState === "attempting") {
        await this.store.update(id, { instagramPublicationState: "uncertain" });
      }
      const safeMessage =
        instagramState === "published"
          ? "Instagram ya publicó esta nota, pero falló otro paso del envío. No se reintentará para evitar duplicados."
          : outcomeUnsafe
            ? "No se pudo confirmar la respuesta de Instagram. El resultado es incierto; revisá la cuenta antes de reintentar."
            : message;
      const retryable =
        !outcomeUnsafe &&
        !hasAdminDecision &&
        !(error instanceof InstagramMediaValidationError) &&
        !/(token|permiso|permission|formato|content-type|no existe|fuera de MEDIA_ROOT)/i.test(safeMessage) &&
        attempts < 5;
      const retryAt = retryable
        ? new Date(Date.now() + [30, 120, 300, 900][Math.min(attempts - 1, 3)]! * 1000).toISOString()
        : null;
      await this.store.update(id, {
        status: retryable ? "scheduled" : "failed",
        scheduledAt: retryAt,
        nextAttemptAt: retryAt,
        attempts,
        lastError: safeMessage,
      });
      if (quotaDay && !outcomeUnsafe) await this.store.releaseInstagramDailyQuota(quotaDay, id);
      if (outcomeUnsafe) {
        throw new InstagramPublicationGuardError(instagramState === "published" ? "already_published" : "uncertain");
      }
      throw error;
    }
  }

  async repostInstagram(
    id: string,
    dryRun = false,
    idempotency?: { key: string; actorId: string },
  ): Promise<ContentItem> {
    const current = await this.required(id);
    if (current.instagramRemoval) {
      throw new Error("Esta publicación fue retirada; no se puede recompartir desde la misma nota");
    }
    if (current.requiresRealPhoto)
      throw new Error(
        "Instagram requiere una foto real, afiche oficial o tapa con procedencia antes de recompartir este borrador",
      );
    if (current.status !== "published") throw new Error("Solo se puede recompartir una nota publicada");
    if (!current.channels.includes("instagram")) throw new Error("La nota no tiene Instagram entre sus canales");
    if (!current.assets.length) throw new Error("Instagram requiere al menos una imagen con URL pública");
    const instagramItem: ContentItem = {
      ...current,
      channels: ["instagram"],
      containerId: null,
      remoteIds: {},
      publishedMediaId: null,
    };
    if (dryRun) {
      await this.publisher.publish(instagramItem, true);
      return current;
    }

    const parsedKey = idempotencyKeySchema.safeParse(idempotency?.key);
    if (!idempotency || !parsedKey.success || !idempotency.actorId.trim())
      throw new Error("Para recompartir la nota se necesita una clave Idempotency-Key válida");
    const operationKey = createHash("sha256")
      .update(`${idempotency.actorId}:content-instagram-repost:${id}:${parsedKey.data}`)
      .digest("hex");
    const resourceKey = createHash("sha256").update(`content-instagram-repost:${id}`).digest("hex");
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("La clave de idempotencia no está configurada");
    const requestHash = createHmac("sha256", secret)
      .update(JSON.stringify({ contentId: id, channels: instagramItem.channels, assets: instagramItem.assets }))
      .digest("hex");
    const operation = await this.store.beginInstagramRepost(operationKey, resourceKey, requestHash);
    if (operation.status === "conflict") throw new ContentIdempotentOperationError("conflict");
    if (operation.status === "pending") throw new ContentIdempotentOperationError("pending");
    if (operation.status === "completed") return operation.result as ContentItem;

    const remote = await this.publisher.publish(instagramItem, false);
    const updated = await this.store.update(id, {
      remoteIds: {
        ...current.remoteIds,
        ...(remote.instagram ? { instagram: remote.instagram } : {}),
      },
      ...(remote.instagram ? { instagramMediaPublishedAt: new Date().toISOString(), instagramMetrics: null } : {}),
      containerId: remote.containerId ?? null,
      publishedMediaId: remote.instagram ?? current.publishedMediaId,
      lastError: null,
    });
    if (!updated) throw new Error("Contenido no encontrado luego de recompartir en Instagram");
    await this.store.completeInstagramRepost(operationKey, updated);
    return updated;
  }

  async refreshInstagramMetrics(id: string, dryRun = false): Promise<ContentItem> {
    const current = await this.required(id);
    const mediaId = current.remoteIds.instagram;
    if (!mediaId) throw new Error("El contenido todavía no tiene una publicación de Instagram");
    const metrics = await this.publisher.getInstagramMetrics(mediaId, dryRun, current.type);
    if (dryRun) return { ...current, instagramMetrics: metrics };
    const publishedAt = current.instagramMediaPublishedAt ?? current.publishedAt;
    if (!publishedAt) {
      const updated = await this.store.update(id, { instagramMetrics: metrics });
      if (!updated) throw new Error("Contenido no encontrado");
      return updated;
    }
    if (
      current.instagramMetrics?.observed?.length &&
      !(current.instagramMetricObservations ?? []).some((entry) => entry.mediaId === mediaId)
    ) {
      const previous = current.instagramMetrics;
      if (Date.parse(previous.fetchedAt) >= Date.parse(publishedAt))
        await this.store.recordInstagramMetrics(id, { mediaId, publishedAt, metrics: previous });
    }
    const recorded = await this.store.recordInstagramMetrics(id, { mediaId, publishedAt, metrics });
    if (!recorded) throw new Error("La publicación cambió durante la consulta de métricas");
    return this.required(id);
  }

  async refreshRecentInstagramMetrics(now = Date.now()) {
    const items = (await this.store.list("published"))
      .map((item) => ({ item, priority: instagramObservationPriority(item, now) }))
      .filter((entry): entry is { item: ContentItem; priority: number } => entry.priority !== null)
      .sort((a, b) => a.priority - b.priority || (b.item.publishedAt ?? "").localeCompare(a.item.publishedAt ?? ""))
      .slice(0, 12)
      .map(({ item }) => item);
    const outcomes = await Promise.allSettled(items.map((item) => this.refreshInstagramMetrics(item.id)));
    let accountStatus: "recorded" | "unavailable" | "failed" = "unavailable";
    try {
      const account = await this.publisher.getInstagramAccountObservation();
      if (account) {
        await this.store.recordInstagramAccount(account);
        accountStatus = "recorded";
      }
    } catch {
      accountStatus = "failed";
    }
    const refreshed = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
    return { refreshed, failed: outcomes.length - refreshed, accountStatus };
  }

  async instagramGrowth(
    options: {
      days: number;
      limit: number;
      pillar?: string;
      topic?: string;
      format?: ContentItem["type"];
      city?: string;
      audienceAge?: string;
      dayType?: "normal" | "extra";
      placement?: "feed" | "story";
    },
    now = Date.now(),
  ) {
    const [contents, accounts] = await Promise.all([this.store.list(), this.store.instagramAccounts()]);
    return analyzeInstagramGrowth(contents, accounts, options, now);
  }

  async instagramMetrics() {
    const contents = await this.store.list();
    const posts = contents.filter((item) => item.remoteIds.instagram && item.instagramMetrics);
    const sum = (key: keyof Omit<NonNullable<ContentItem["instagramMetrics"]>, "fetchedAt" | "observed">) =>
      posts.reduce((total, item) => total + (item.instagramMetrics?.[key] ?? 0), 0);
    return {
      posts: posts.length,
      totals: {
        likes: sum("likes"),
        comments: sum("comments"),
        saves: sum("saves"),
        shares: sum("shares"),
        reach: sum("reach"),
        impressions: sum("impressions"),
        plays: sum("plays"),
        totalInteractions: sum("totalInteractions"),
      },
      updatedAt:
        posts
          .map((item) => item.instagramMetrics!.fetchedAt)
          .sort()
          .at(-1) ?? null,
      items: posts.map((item) => ({
        id: item.id,
        title: item.title,
        publishedAt: item.publishedAt,
        mediaId: item.remoteIds.instagram,
        metrics: item.instagramMetrics,
      })),
    };
  }

  async publishDue(): Promise<void> {
    const now = Date.now();
    const due = (await this.store.list())
      .filter(
        (item) =>
          ["scheduled", "failed"].includes(item.status) &&
          (item.nextAttemptAt ?? item.scheduledAt) &&
          Date.parse(item.nextAttemptAt ?? item.scheduledAt!) <= now,
      )
      .sort((left, right) => Date.parse(left.scheduledAt ?? "") - Date.parse(right.scheduledAt ?? ""));
    for (const item of due) {
      try {
        await this.publish(item.id);
      } catch (error) {
        if (error instanceof InstagramDailyQuotaError) {
          await this.store.updateIfStatus(item.id, item.status, {
            status: "failed",
            scheduledAt: null,
            nextAttemptAt: null,
            lastError: error.message,
          });
        }
        console.error(`No se pudo publicar ${item.id}:`, (error as Error).message);
      }
    }
  }

  async required(id: string): Promise<ContentItem> {
    const item = await this.store.get(id);
    if (!item) throw new Error("Contenido no encontrado");
    return item;
  }

  async removeInstagramPublication(
    id: string,
    actorId: string,
    reason: string,
  ): Promise<{ status: "removed" | "already_removed" | "unsupported_connection"; note: ContentItem; reason?: string }> {
    const item = await this.required(id);
    if (item.status !== "published" || !item.channels.includes("instagram") || !item.remoteIds.instagram) {
      throw new Error("La nota no tiene una publicación de Instagram propia que se pueda retirar");
    }
    if (item.instagramRemoval?.status === "removed") return { status: "already_removed", note: item };
    if (item.instagramRemoval?.status === "owner_reported") {
      throw new Error("La retirada manual fue declarada por el titular; verificá el estado remoto antes de eliminar");
    }
    if (item.containerId && item.containerId === item.remoteIds.instagram) {
      // For a published carousel, remoteIds.instagram is the album parent; containerId
      // is only the creation container and must never be substituted as a delete target.
    }
    const attemptId = randomUUID();
    const claimed = await this.store.claimInstagramRemoval(
      id,
      attemptId,
      new Date(Date.now() - 10 * 60_000).toISOString(),
    );
    if (!claimed)
      throw new Error("Ya hay una retirada en curso o la nota cambió; verificá el estado antes de reintentar");
    try {
      const result = await this.publisher.deleteInstagramMedia(item.remoteIds.instagram);
      if (result.status === "unsupported_connection")
        return { status: result.status, note: item, reason: result.reason };
      const updated = await this.store.updateIfStatus(id, "published", {
        instagramRemoval: {
          status: "removed",
          mediaId: item.remoteIds.instagram,
          actorId,
          reason,
          reportedAt: item.instagramRemoval?.reportedAt ?? new Date().toISOString(),
          removedAt: new Date().toISOString(),
          remoteOutcome: result.status === "deleted" ? "deleted" : "already_absent",
          ...(item.instagramRemoval?.verification ? { verification: item.instagramRemoval.verification } : {}),
        },
        instagramRemovalAttempt: null,
      });
      if (!updated) throw new Error("La nota cambió durante la retirada; volvé a verificar el estado en Meta");
      return { status: "removed", note: updated };
    } finally {
      await this.store.releaseInstagramRemoval(id, attemptId);
    }
  }

  async recordOwnerReportedInstagramRemoval(id: string, actorId: string, reason: string): Promise<ContentItem> {
    const item = await this.required(id);
    if (item.status !== "published" || !item.channels.includes("instagram") || !item.remoteIds.instagram) {
      throw new Error("La nota no tiene una publicación de Instagram propia para registrar");
    }
    if (item.instagramRemoval) return item;
    const updated = await this.store.updateIfStatus(id, "published", {
      instagramRemoval: {
        status: "owner_reported",
        mediaId: item.remoteIds.instagram,
        actorId,
        reason,
        reportedAt: new Date().toISOString(),
        verification: { status: "unverified", checkedAt: new Date().toISOString() },
      },
    });
    if (!updated) throw new Error("La nota cambió durante el registro de la retirada manual");
    return updated;
  }

  async verifyOwnerReportedInstagramRemoval(id: string): Promise<{
    status: "verified_present" | "verified_absent" | "unverified";
    note: ContentItem;
    permalink?: string;
    reason?: string;
  }> {
    const item = await this.required(id);
    if (!item.instagramRemoval || item.instagramRemoval.status !== "owner_reported") {
      throw new Error("No hay una retirada manual declarada que verificar");
    }
    const result = await this.publisher.verifyInstagramRemoval(item.instagramRemoval.mediaId);
    const checkedAt = new Date().toISOString();
    const status: "verified_present" | "verified_absent" | "unverified" =
      result.status === "visible"
        ? "verified_present"
        : result.status === "confirmed_absent"
          ? "verified_absent"
          : "unverified";
    const removal = {
      ...item.instagramRemoval,
      verification: {
        status,
        checkedAt,
        ...(result.status === "visible" && result.permalink ? { permalink: result.permalink } : {}),
        ...(result.status === "unsupported_connection" ? { reason: result.reason } : {}),
      },
      ...(result.status === "confirmed_absent"
        ? { status: "removed" as const, removedAt: checkedAt, remoteOutcome: "already_absent" as const }
        : {}),
    };
    const updated = await this.store.updateIfStatus(item.id, item.status, { instagramRemoval: removal });
    if (!updated) throw new Error("La nota cambió durante la verificación remota");
    return {
      status,
      note: updated,
      ...(result.status === "visible" && result.permalink ? { permalink: result.permalink } : {}),
      ...(result.status === "unsupported_connection" ? { reason: result.reason } : {}),
    };
  }
}

export type { ContentInput };
