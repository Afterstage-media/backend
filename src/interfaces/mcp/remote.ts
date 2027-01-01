import { argentinaEditorialDate } from "../../application/ai-news-manager.js";
import { isPreparationOnlyStory } from "../../application/editorial-reserve.js";
import { instagramPhotoRightsReadiness } from "../../application/content-manager.js";
import cors from "cors";
import { createHash, createHmac } from "node:crypto";
import express, { type Express, type RequestHandler } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { z } from "zod";
import type { McpEventSubscriptionStore } from "./events.js";
import {
  eventsListRequestSchema,
  eventsSubscribeRequestSchema,
  eventsUnsubscribeRequestSchema,
  parseWebhookSecret,
  publicationEventDefinition,
  subscriptionExpiresAt,
  subscriptionIdentity,
  validateCallbackUrl,
  verifyCallbackChallenge,
  type CallbackVerifier,
} from "./events.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { ContentManager } from "../../application/content-manager.js";
import { BugReportManager } from "../../application/bug-report-manager.js";
import { bugReportInputSchema } from "../../domain/bug-reports/types.js";
import { PlatformManager } from "../../application/platform-manager.js";
import { IdempotentOperationError } from "../../application/press-manager.js";
import { InstagramCommunity } from "../../infrastructure/integrations/instagram-community.js";
import type { InstagramTrustedCollaboratorStore } from "../../infrastructure/persistence/instagram-trusted-collaborators.js";
import type { InstagramConnectionStore } from "../../infrastructure/persistence/instagram-connections.js";
import { channels, contentStatuses, imageInputSchema, type ContentItem } from "../../domain/content/types.js";
import {
  correctedCarouselImageSchema,
  instagramCarouselInputSchema,
  instagramSocialPublicationInputShape,
  instagramEditorialGraphicInputSchema,
  publicInstagramDraft,
} from "../../domain/content/social-carousel.js";
import { socialEditorialStandardsSchema } from "../../domain/content/social-editorial-standards.js";
import { editorialCatalog, rankEditorialCandidates } from "../../domain/content/editorial-catalog.js";
import type { EditorialCatalogRepository } from "../../domain/content/editorial-catalog.js";
import { editorialFeedSchema } from "../../domain/content/editorial-catalog.js";
import { EditorialRadar } from "../../application/editorial-radar.js";
import { MemoryEditorialCatalogStore } from "../../infrastructure/persistence/editorial-catalog-store.js";
import type { SocialTemplateRepository } from "../../domain/content/social-template.js";
import { MemorySocialTemplateStore } from "../../infrastructure/persistence/social-templates.js";
import {
  socialSeriesSchema,
  socialSeriesInputShape,
  type SocialSeriesRepository,
} from "../../domain/content/social-series.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import { PressManager } from "../../application/press-manager.js";
import {
  createWeeklyMusicAgenda,
  parseMusicSourceDomains,
  parseMusicZones,
} from "../../application/weekly-music-agenda.js";
import { EventsFeed } from "../../infrastructure/integrations/events-feed.js";
import { MailboxManager } from "../../application/mailbox-manager.js";
import type { MailRepository } from "../../infrastructure/persistence/mail-store.js";
import { mailRouteInputSchema, mailRoutePatchSchema } from "../../domain/mail/routing.js";
import { blockedSendersSchema } from "../../domain/mail/blacklist.js";
import { mailReplyIdempotencyKeySchema, mailReplySchema } from "../../domain/mail/types.js";
import { idempotencyKeySchema } from "../../domain/idempotency.js";
import {
  coverageApplicationSchema,
  coverageRequestSchema,
  forumPostSchema,
  forumThreadSchema,
  insuranceRequestSchema,
  marketplaceListingSchema,
  photographerProfileSchema,
  transportOfferSchema,
  transportRequestSchema,
} from "../../domain/platform/types.js";
import { editorialVoiceInputSchema } from "../../domain/editorial-voice/types.js";
import {
  MemoryEditorialVoiceStore,
  type EditorialVoiceRepository,
} from "../../infrastructure/persistence/editorial-voice-store.js";
import {
  directoryInputSchema,
  directoryKinds,
  directoryStatuses,
  directoryPatchSchema,
} from "../../domain/directory/types.js";
import {
  accreditationStatuses,
  accreditationSchema,
  contactSchema,
  coverageSchema,
  eventSchema,
  mcpCreateEventSchema,
  eventStatuses,
  mediaKitSchema,
  replacementProfiles,
  replacementSearchSchema,
  replacementStatuses,
} from "../../domain/press/types.js";
import { eventScheduleExpired } from "../../domain/press/event-schedule.js";
import { McpOAuthProvider, mcpScopes, type McpScope, type McpOAuthStore } from "./oauth.js";
import {
  actorFromRequest,
  authenticateUser,
  createDistributedLoginRateLimit,
  isLoginCaptchaRequired,
  issueAccessToken,
  loginCaptchaSiteKey,
  LoginCaptchaUnavailable,
  requireSecureTransport,
  setAuthCookie,
  verifyAdaptiveLoginCaptcha,
  type UserDirectory,
} from "../http/security.js";
import { log } from "../http/logger.js";
import { canUseScope, canUseTool, toolScopes, type McpScope } from "./policy.js";
import type { Role, Permission } from "../http/security.js";
import type { AiNewsManager } from "../../application/ai-news-manager.js";
import { splitEditorialAutomationRuns } from "../../application/editorial-scheduler.js";
import { aiAnalysisSchema, sourceInputSchema } from "../../domain/ai-news/types.js";
import type { MediaAssetService } from "../../infrastructure/integrations/media-storage.js";

type McpExtra = { authInfo?: { scopes: string[]; extra?: Record<string, unknown> } };

const authFromExtra = (extra: McpExtra, scope: McpScope, allowedRoles?: readonly string[]) => {
  const scopes = extra.authInfo?.scopes ?? [];
  const roles = Array.isArray(extra.authInfo?.extra?.roles)
    ? extra.authInfo.extra.roles.filter((role): role is Role => typeof role === "string")
    : [];
  const permissions = Array.isArray(extra.authInfo?.extra?.permissions)
    ? extra.authInfo.extra.permissions.filter((permission): permission is Permission => typeof permission === "string")
    : [];
  if (
    (!scopes.includes(scope) && !scopes.includes("capabilities:role-derived")) ||
    !canUseScope({ roles, permissions }, scope)
  )
    throw new Error(`Se requiere acceso vigente a ${scope}`);
  const userId = typeof extra.authInfo.extra?.userId === "string" ? extra.authInfo.extra.userId : "";
  if (!userId) throw new Error("La identidad del usuario no está disponible");
  if (allowedRoles && !allowedRoles.some((role) => roles.includes(role))) {
    throw new Error("Tu usuario no tiene permiso para consultar este módulo");
  }
  return {
    userId,
    roles,
    permissions,
  };
};

const textResult = (value: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

const aiNewsItemOutputSchema = z.object({
  id: z.string().uuid(),
  sourceId: z.string(),
  sourceName: z.string(),
  topic: z.string(),
  title: z.string(),
  url: z.string().url(),
  summary: z.string(),
  scrapedAt: z.string(),
});
const aiNewsWeeklyOutputSchema = z.object({
  query: z.string(),
  windowStart: z.string(),
  windowEnd: z.string(),
  stories: z.array(
    z.object({
      itemIds: z.array(z.string().uuid()),
      relevanceScore: z.number().int(),
      reason: z.string(),
      coverage: z.enum(["festivals", "artists", "independent", "music-streams", "industry"]).optional(),
      items: z.array(aiNewsItemOutputSchema),
    }),
  ),
  candidatesScanned: z.number().int(),
  duplicateItemsGrouped: z.number().int(),
  rankingMethod: z.enum(["gemini", "recency-fallback", "no-verified-evidence"]),
  sourceEnrichment: z.object({
    attempted: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
});

const runMcpIdempotentOperation = async <T extends Record<string, unknown>>(
  press: PressManager,
  actorId: string,
  action: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
  perform: () => Promise<T>,
): Promise<T> => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("No se puede asegurar el reintento de esta operación ahora");
  const requestHash = createHmac("sha256", secret).update(JSON.stringify({ action, payload })).digest("hex");
  const operationKey = createHash("sha256").update(`mcp:${action}:${actorId}:${idempotencyKey}`).digest("hex");
  const operation = await press.beginIdempotentOperation(operationKey, requestHash);
  if (operation.status === "conflict" || operation.status === "pending")
    throw new IdempotentOperationError(operation.status);
  if (operation.status === "completed") return operation.result as T;
  const result = await perform();
  await press.completeIdempotentOperation(operationKey, result);
  return result;
};

const publicNote = ({ idempotencyKey: _idempotencyKey, ...note }: ContentItem) => note;
const publicCarousel = publicInstagramDraft;

const profileOutputSchema = z.object({
  userId: z.string(),
  roles: z.array(z.string()),
  permissions: z.array(z.string()),
  consentedScopes: z.array(z.string()),
  toolGrantPolicy: z.enum(["scope_derived", "explicit"]),
  toolGrantPolicySource: z.enum([
    "token_metadata",
    "legacy_saved_list",
    "legacy_scope_derived",
    "legacy_full_catalog_snapshot",
  ]),
  explicitlyGrantedTools: z.array(z.string()),
  effectiveToolNames: z.array(z.string()),
});
const notesOutputSchema = z.object({
  notes: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
const noteMutationOutputSchema = z
  .object({
    id: z.string(),
    status: z.enum(contentStatuses),
    updatedBy: z.string(),
  })
  .passthrough();
const socialEditorialGuidanceSchema = z.object({
  purpose: z.string(),
  angle: z.string(),
  verify: z.array(z.string()),
  slidePlan: z.array(z.string()),
  caption: z.string(),
  voice: z.string(),
  avoid: z.array(z.string()),
});
const socialTemplatesOutputSchema = z.object({
  editorialStandards: socialEditorialStandardsSchema,
  templates: z.array(
    z.object({
      id: z.string(),
      visualStyleId: z.string(),
      outputType: z.enum(["post", "story", "carousel"]),
      name: z.string(),
      description: z.string(),
      canvas: z.object({ width: z.number().int(), height: z.number().int() }),
      visualStyle: z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        layout: z.enum(["photo-overlay", "split-panel", "type-poster"]),
        coverEyebrow: z.string(),
        palette: z.object({
          background: z.string(),
          foreground: z.string(),
          accent: z.string(),
          overlay: z.string(),
        }),
      }),
    }),
  ),
  editorialGuides: z.array(
    z.object({
      templateId: z.string(),
      slug: z.string(),
      name: z.string(),
      description: z.string(),
      editorialSection: z.string(),
      outputType: z.string(),
      channels: z.array(z.string()),
      templateVersion: z.number().int().positive(),
      guidanceVersion: z.number().int().nonnegative(),
      fields: z.array(z.object({ key: z.string(), label: z.string(), required: z.boolean(), maxLength: z.number() })),
      slides: z.array(
        z.object({
          eyebrow: z.string(),
          titleField: z.string(),
          bodyField: z.string().optional(),
          accent: z.string(),
          background: z.string(),
        }),
      ),
      editorialGuidance: socialEditorialGuidanceSchema,
    }),
  ),
  totalStyles: z.number().int().nonnegative(),
  totalGuides: z.number().int().nonnegative(),
});
const socialSeriesOutputSchema = z.object({ series: z.array(z.unknown()), total: z.number().int().nonnegative() });
const socialSeriesMutationOutputSchema = z.object({ series: z.unknown() });
const carouselOutputSchema = z.object({
  id: z.string(),
  status: z.enum(contentStatuses),
  createdBy: z.string(),
  title: z.string(),
  instagramCopy: z.string(),
  templateId: z.string(),
  templateVersion: z.number().int().positive(),
  images: z.array(
    z
      .object({ slide: z.number().int().positive(), url: z.string().url(), altText: z.string(), credit: z.string() })
      .passthrough(),
  ),
  slides: z.array(
    z
      .object({
        slide: z.number().int().positive(),
        sourceAssetId: z.string(),
        imageUrl: z.string().url(),
        text: z.string(),
        altText: z.string(),
        credit: z.string(),
      })
      .passthrough(),
  ),
});
const seriesDraftOutputSchema = carouselOutputSchema.extend({ seriesNextRunAt: z.string().nullable() });
const noteOutputSchema = z.object({ id: z.string(), status: z.enum(contentStatuses) }).passthrough();
const noteUpdateFields = {
  type: z.enum(["article", "post", "carousel", "reel", "story"]).optional(),
  title: z.string().trim().min(1).max(180).optional(),
  summary: z.string().max(600).optional(),
  body: z.string().optional(),
  instagramCopy: z.string().max(2200).optional(),
  facebookCopy: z.string().optional(),
  tags: z.array(z.string().max(80)).optional(),
  channels: z.array(z.enum(channels)).optional(),
  scheduledAt: z.string().datetime().nullable().optional(),
  notes: z.string().optional(),
  author: z.string().max(180).optional(),
  photographer: z.string().max(180).optional(),
  source: z.string().max(500).optional(),
  seoTitle: z.string().max(180).optional(),
  seoDescription: z.string().max(320).optional(),
  canonicalUrl: z.string().url().or(z.literal("")).optional(),
  featured: z.boolean().optional(),
};
const eventOutputSchema = z.object({ id: z.string(), createdBy: z.string() }).passthrough();
const accreditationOutputSchema = z.object({ id: z.string(), managedBy: z.string() }).passthrough();
const pressRecordOutputSchema = z.object({ id: z.string() }).passthrough();
const pressRemovalOutputSchema = z.object({ id: z.string(), deleted: z.boolean() });
const statisticsOutputSchema = z
  .object({
    publications: z.record(z.string(), z.unknown()),
    agenda: z.record(z.string(), z.unknown()),
  })
  .passthrough();
const agendaOutputSchema = z.object({
  events: z.array(z.unknown()),
  accreditations: z.array(z.unknown()),
  coverages: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
const directoryOutputSchema = z.object({
  items: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
const replacementsOutputSchema = z.object({
  searches: z.array(z.unknown()),
  applications: z.array(z.unknown()).optional(),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});
const editorialVoiceOutputSchema = z.object({
  configured: z.boolean(),
  authorId: z.string(),
  guide: z.string(),
  examples: z.array(z.string()),
  revision: z.number().int().nonnegative(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});
const mailRouteOutputSchema = z.object({
  id: z.string(),
  address: z.string(),
  label: z.string(),
  kind: z.enum(["personal", "distribution"]),
  destinations: z.array(z.string()),
});
const mailRoutesOutputSchema = z.object({ routes: z.array(mailRouteOutputSchema) });
const mailBlacklistOutputSchema = z.object({ entries: z.array(z.string()) });
const mailThreadSummaryOutputSchema = z.object({
  id: z.string(),
  subject: z.string(),
  mailbox: z.string().optional(),
  mailboxType: z.enum(["personal", "distribution"]).optional(),
  mailboxLabel: z.string().optional(),
  participants: z.array(z.string()),
  lastMessageAt: z.string(),
  unreadCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  preview: z.string(),
  lastDirection: z.enum(["inbound", "outbound"]),
});
const mailMessageOutputSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  messageId: z.string(),
  deliveredTo: z.string().optional(),
  replyTo: z.string().optional(),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()),
  from: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
  html: z.string().optional(),
  receivedAt: z.string(),
  createdAt: z.string(),
  readAt: z.string().nullable().optional(),
});
const mailThreadOutputSchema = z.object({
  id: z.string(),
  subject: z.string(),
  mailbox: z.string().optional(),
  mailboxType: z.enum(["personal", "distribution"]).optional(),
  mailboxLabel: z.string().optional(),
  participants: z.array(z.string()),
  lastMessageAt: z.string(),
  unreadCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
  messages: z.array(mailMessageOutputSchema),
});

const readNotesRoles = ["admin", "editor", "press", "auditor"] as const;
const writeNotesRoles = ["admin", "editor"] as const;
const readAgendaRoles = ["admin", "press", "auditor"] as const;
const readWeeklyAgendaRoles = ["admin", "editor", "press", "auditor"] as const;
const readDirectoryRoles = ["admin", "editor", "press", "directory", "auditor"] as const;
const writeDirectoryRoles = ["admin", "editor", "press", "directory"] as const;
const readReplacementsRoles = ["admin", "press", "auditor"] as const;
const readEditorialVoiceRoles = ["admin", "editor", "press", "auditor"] as const;
const writeEditorialVoiceRoles = ["admin", "editor", "press"] as const;
const readMailRoles = ["admin", "editor"] as const;
const writeMailRoles = ["admin", "editor"] as const;
const replyMailRoles = ["admin", "editor", "press", "community"] as const;

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const oauthReturnPath = (value: unknown, publicUrl: URL): string | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const target = new URL(value, publicUrl);
    if (target.origin !== publicUrl.origin || target.pathname !== "/authorize") return undefined;
    return `${target.pathname}${target.search}`;
  } catch {
    return undefined;
  }
};

const renderOAuthLogin = (returnTo: string, errorMessage?: string, captchaSiteKey?: string): string =>
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ingresar a Afterstage</title><style>body{font:16px system-ui;background:#f4f0e8;color:#171717;margin:0;padding:32px}.card{background:#fff;border:2px solid #171717;max-width:560px;margin:8vh auto;padding:32px;box-shadow:8px 8px #c7f36a}h1{font-size:42px;letter-spacing:-.06em;margin-top:0}label{display:block;font-weight:700;margin:18px 0 6px}input{box-sizing:border-box;border:1px solid #171717;font:inherit;padding:12px;width:100%}button{background:#171717;color:#fff;border:0;font:inherit;font-weight:700;margin-top:24px;padding:13px 18px;width:100%}small{color:#57534e}.error{color:#a11f1f;font-weight:700}</style><main class="card"><h1>Ingresar a Afterstage</h1><p>Iniciá sesión para continuar con la conexión segura.</p>${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ""}<form method="post" action="/oauth/login"><input type="hidden" name="return_to" value="${escapeHtml(returnTo)}"><label for="identifier">Usuario o email</label><input id="identifier" name="identifier" autocomplete="username" required><label for="password">Contraseña</label><input id="password" name="password" type="password" autocomplete="current-password" required>${captchaSiteKey ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(captchaSiteKey)}" data-action="login"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}<button type="submit">Ingresar y continuar</button></form><small>La contraseña se envía únicamente a Afterstage mediante HTTPS y no se comparte con el MCP.</small></main></html>`;

export const createRemoteMcpServer = (
  manager: ContentManager,
  press: PressManager = new PressManager(),
  directory: DirectoryManager = new DirectoryManager(),
  roles?: readonly string[],
  editorialVoice: EditorialVoiceRepository = new MemoryEditorialVoiceStore(),
  socialTemplates?: SocialTemplateRepository,
  mailbox?: MailRepository,
  instagramTrustedCollaborators?: InstagramTrustedCollaboratorStore,
  instagramConnections?: InstagramConnectionStore,
  socialSeries?: SocialSeriesRepository,
  platform: PlatformManager = new PlatformManager(),
  correlationId?: string,
  aiNews?: AiNewsManager,
  bugReports?: BugReportManager,
  eventSubscriptions?: McpEventSubscriptionStore,
  verifyEventCallback: CallbackVerifier = verifyCallbackChallenge,
  verifiedAuth?: { scopes: string[]; extra?: Record<string, unknown> },
  media?: MediaAssetService,
  editorialCatalogStore?: EditorialCatalogRepository,
  eventsFeed: Pick<EventsFeed, "list"> = new EventsFeed(),
) => {
  const server = new McpServer({
    name: "afterstage-notes",
    version: "1.0.0",
  });
  const canSubscribe = (auth?: { scopes: string[]; extra?: Record<string, unknown> }) => {
    const actorRoles = Array.isArray(auth?.extra?.roles) ? auth.extra.roles : [];
    return (
      !!auth?.extra?.userId &&
      auth.scopes.includes("notes:read") &&
      actorRoles.some((role) => role === "admin" || role === "editor")
    );
  };
  if (process.env.MCP_EVENTS_ENABLED === "true" && eventSubscriptions) {
    server.server.registerCapabilities({ events: {} } as never);
    server.server.setRequestHandler(eventsListRequestSchema, async (_request, extra) => ({
      events: canSubscribe(extra.authInfo) ? [publicationEventDefinition] : [],
    }));
    server.server.setRequestHandler(eventsSubscribeRequestSchema, async ({ params }, extra) => {
      const ownerId = typeof extra.authInfo?.extra?.userId === "string" ? extra.authInfo.extra.userId : undefined;
      if (!ownerId || !canSubscribe(extra.authInfo))
        throw new McpError(ErrorCode.InvalidRequest, "No autorizado para suscribirse a novedades editoriales");
      if (Object.keys(params.arguments).length)
        throw new McpError(ErrorCode.InvalidParams, "La suscripción no acepta filtros");
      let secret: string;
      let callbackUrl: URL;
      try {
        secret = params.delivery.secret;
        parseWebhookSecret(secret);
        callbackUrl = validateCallbackUrl(params.delivery.url);
      } catch {
        throw new McpError(ErrorCode.InvalidParams, "Se requiere un destino HTTPS público y una clave webhook válida");
      }
      const id = subscriptionIdentity(ownerId, callbackUrl.toString(), params.name, params.arguments);
      try {
        await verifyEventCallback(callbackUrl.toString(), secret, id);
      } catch (error) {
        const reason =
          error instanceof Error &&
          ["callback_unreachable", "callback_not_public", "challenge_failed"].includes(error.message)
            ? error.message
            : "challenge_failed";
        throw new McpError(-32015, "No se pudo verificar el destino webhook", { reason });
      }
      const refreshBefore = subscriptionExpiresAt();
      const existing = await eventSubscriptions.getEventSubscription(ownerId, id);
      const createdAt = existing?.createdAt ?? new Date().toISOString();
      await eventSubscriptions.putEventSubscription({
        id,
        ownerId,
        name: params.name,
        arguments: {},
        callbackUrl: callbackUrl.toString(),
        secret,
        expiresAt: refreshBefore,
        createdAt,
        active: true,
      });
      return { id, refreshBefore, cursor: null, truncated: false };
    });
    server.server.setRequestHandler(eventsUnsubscribeRequestSchema, async ({ params }, extra) => {
      const ownerId = typeof extra.authInfo?.extra?.userId === "string" ? extra.authInfo.extra.userId : undefined;
      if (!ownerId) throw new McpError(ErrorCode.InvalidRequest, "Se requiere una sesión autenticada");
      return { unsubscribed: await eventSubscriptions.deleteEventSubscription(ownerId, params.id) };
    });
  }
  // The HTTP entry point supplies the verified request identity. The callback
  // checks the same policy again using the authenticated transport context.
  const catalogActor = verifiedAuth
    ? {
        roles: (Array.isArray(verifiedAuth.extra?.roles) ? verifiedAuth.extra.roles : []) as Role[],
        permissions: (Array.isArray(verifiedAuth.extra?.permissions)
          ? verifiedAuth.extra.permissions
          : []) as Permission[],
      }
    : roles
      ? { roles: roles as Role[], permissions: [] as Permission[] }
      : undefined;
  const catalogGrants = verifiedAuth
    ? ((Array.isArray(verifiedAuth.extra?.grantedTools) ? verifiedAuth.extra.grantedTools : []) as string[])
    : undefined;
  const registeredToolNames = new Set<string>();
  const mailboxManager = mailbox ? new MailboxManager(mailbox, undefined, press) : undefined;
  const templates = socialTemplates ?? new MemorySocialTemplateStore();
  const instagramService = instagramTrustedCollaborators
    ? new InstagramCommunity(instagramTrustedCollaborators, instagramConnections)
    : undefined;
  const registerTool = <
    OutputArgs extends ZodRawShapeCompat | AnySchema,
    InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    callback: ToolCallback<InputArgs>,
  ) => {
    if (!Object.hasOwn(toolScopes, name)) return;
    if (catalogActor && !canUseTool(catalogActor, verifiedAuth?.scopes ?? [...mcpScopes], name, catalogGrants)) return;
    const tracedCallback = async (
      input: Parameters<ToolCallback<InputArgs>>[0],
      extra: Parameters<ToolCallback<InputArgs>>[1],
    ) => {
      const startedAt = Date.now();
      try {
        const auth = extra?.authInfo;
        const identity = auth?.extra;
        const actor = {
          roles: (Array.isArray(identity?.roles) ? identity.roles : []) as Role[],
          permissions: (Array.isArray(identity?.permissions) ? identity.permissions : []) as Permission[],
        };
        const grants = Array.isArray(identity?.grantedTools)
          ? identity.grantedTools.filter((item): item is string => typeof item === "string")
          : undefined;
        if (!identity?.userId || !auth || !canUseTool(actor, auth.scopes, name, grants))
          throw new Error("Permisos insuficientes para esta herramienta");
        const result = await callback(input, extra!);
        log("info", "mcp_tool_completed", {
          correlationId,
          tool: name,
          durationMs: Date.now() - startedAt,
        });
        return result;
      } catch (error) {
        log("error", "mcp_tool_failed", {
          correlationId,
          tool: name,
          durationMs: Date.now() - startedAt,
          errorType: error instanceof Error ? error.name : "UnknownError",
        });
        throw error;
      }
    };
    const registered = server.registerTool(name, config, tracedCallback as ToolCallback<InputArgs>);
    registeredToolNames.add(name);
    return registered;
  };

  registerTool(
    "obtener_versiones_deployadas",
    {
      title: "Consultar versiones desplegadas",
      description:
        "Consulta identidades de release observables del backend que atiende este MCP y del frontend servido en el origen fijo de Afterstage. No infiere ejecución a partir de tags GitOps; devuelve unknown si falta evidencia runtime.",
      inputSchema: {},
      outputSchema: z.object({
        checkedAt: z.string().datetime(),
        backend: z.object({
          status: z.enum(["observed", "unknown"]),
          source: z.string(),
          version: z.string(),
          commit: z.string(),
          buildRun: z.string(),
        }),
        frontend: z.object({
          status: z.enum(["observed", "unknown", "unavailable", "invalid"]),
          source: z.string(),
          version: z.string(),
          commit: z.string(),
          buildRun: z.string(),
        }),
        ci: z.object({
          status: z.enum(["observed", "unknown"]),
          source: z.string(),
          backendBuildRun: z.string(),
          frontendBuildRun: z.string(),
        }),
        configuration: z.object({ status: z.enum(["unknown"]), source: z.string(), note: z.string() }),
      }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      const identity = (value: unknown, pattern: RegExp) =>
        typeof value === "string" && pattern.test(value) ? value : "unknown";
      const versionPattern = /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]{1,70})?$/;
      const shaPattern = /^[a-fA-F0-9]{7,64}$/;
      const runPattern = /^\d+(?:\.\d+)?$/;
      const version = identity(process.env.AFTERSTAGE_RELEASE_VERSION, versionPattern);
      const commit = identity(process.env.AFTERSTAGE_RELEASE_SHA, shaPattern);
      const buildRun = identity(process.env.AFTERSTAGE_BUILD_RUN, runPattern);
      const backendObserved = version !== "unknown" || commit !== "unknown" || buildRun !== "unknown";
      const source =
        "backend process environment baked into the running container; metadata not configured means unknown";
      const frontendSource =
        "https://afterstage.ar/version.json (fixed first-party origin; metadata served by active frontend)";
      let frontend: {
        status: "observed" | "unknown" | "unavailable" | "invalid";
        source: string;
        version: string;
        commit: string;
        buildRun: string;
      } = { status: "unknown", source: frontendSource, version: "unknown", commit: "unknown", buildRun: "unknown" };
      try {
        const response = await fetch("https://afterstage.ar/version.json", {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(2500),
          cache: "no-store",
          redirect: "error",
        });
        if (!response.ok) {
          frontend.status = "unavailable";
        } else {
          const reader = response.body?.getReader();
          let rawText = "";
          let byteCount = 0;
          const decoder = new TextDecoder();
          if (reader) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              byteCount += value.byteLength;
              if (byteCount > 4096) {
                frontend.status = "invalid";
                await reader.cancel().catch(() => undefined);
                break;
              }
              rawText += decoder.decode(value, { stream: true });
            }
            rawText += decoder.decode();
          }
          if (frontend.status !== "invalid") {
            try {
              const raw: unknown = JSON.parse(rawText);
              if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid release metadata");
              const metadata = raw as Record<string, unknown>;
              frontend.version = identity(metadata.version, versionPattern);
              frontend.commit = identity(metadata.commit, shaPattern);
              frontend.buildRun = identity(metadata.buildRun, runPattern);
              if ([frontend.version, frontend.commit, frontend.buildRun].some((field) => field !== "unknown"))
                frontend.status = "observed";
              else if (["version", "commit", "buildRun"].some((field) => field in metadata))
                frontend.status = "invalid";
            } catch {
              frontend.status = "invalid";
            }
          }
        }
      } catch {
        frontend.status = "unavailable";
      }
      return textResult({
        checkedAt: new Date().toISOString(),
        backend: { status: backendObserved ? "observed" : "unknown", source, version, commit, buildRun },
        frontend,
        ci: {
          status: buildRun !== "unknown" || frontend.buildRun !== "unknown" ? "observed" : "unknown",
          source:
            "Build run identifiers embedded in the running artifacts; not the latest CI run or its current status.",
          backendBuildRun: buildRun,
          frontendBuildRun: frontend.buildRun,
        },
        configuration: {
          status: "unknown",
          source: "Kubernetes ConfigMap/Secret revisions are not exposed by the running process and are not queried.",
          note: "Secret values, hashes, and revisions are intentionally not read or returned.",
        },
      });
    },
  );

  registerTool(
    "get_profile",
    {
      title: "Perfil de Afterstage",
      description:
        "Devuelve identidad, scopes consentidos, política de grant y nombres de herramientas que esta sesión autenticada expone ahora. No devuelve tokens ni IDs de credenciales. Si una herramienta aparece aquí pero no en el cliente, el catálogo visible del cliente puede estar desactualizado.",
      inputSchema: {},
      outputSchema: profileOutputSchema,
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      const profile = authFromExtra(extra, "notes:read");
      const auth = extra.authInfo!;
      const identity = auth.extra ?? {};
      const rawGrantPolicy = identity.toolGrantPolicy;
      const hasGrantList = Array.isArray(identity.grantedTools);
      const toolGrantPolicy =
        rawGrantPolicy === "scope_derived" || rawGrantPolicy === "explicit"
          ? rawGrantPolicy
          : hasGrantList
            ? "explicit"
            : "scope_derived";
      const rawGrantPolicySource = identity.toolGrantPolicySource;
      const toolGrantPolicySource =
        rawGrantPolicySource === "token_metadata" ||
        rawGrantPolicySource === "legacy_saved_list" ||
        rawGrantPolicySource === "legacy_scope_derived" ||
        rawGrantPolicySource === "legacy_full_catalog_snapshot"
          ? rawGrantPolicySource
          : rawGrantPolicy === "scope_derived" || rawGrantPolicy === "explicit"
            ? "token_metadata"
            : hasGrantList
              ? "legacy_saved_list"
              : "legacy_scope_derived";
      const rawGrantedTools = identity.grantedTools;
      const grantedTools = Array.isArray(rawGrantedTools)
        ? rawGrantedTools.filter((name: unknown): name is string => typeof name === "string")
        : undefined;
      const actor = { roles: profile.roles as Role[], permissions: profile.permissions as Permission[] };
      const effectiveToolNames = [...registeredToolNames]
        .filter((name) => canUseTool(actor, auth.scopes, name, grantedTools))
        .sort();

      return textResult({
        ...profile,
        consentedScopes: [...auth.scopes].sort(),
        toolGrantPolicy,
        toolGrantPolicySource,
        explicitlyGrantedTools: toolGrantPolicy === "explicit" ? (grantedTools ?? []) : [],
        effectiveToolNames,
      });
    },
  );

  const aiNewsUnavailable = (): never => {
    throw new Error("El módulo de novedades no está configurado");
  };
  {
    const activeEditorialStore = editorialCatalogStore ?? new MemoryEditorialCatalogStore();
    const radar = new EditorialRadar(activeEditorialStore);
    registerTool(
      "configurar_fuente_editorial",
      {
        title: "Configurar fuente de un pilar editorial",
        description: "Guarda o actualiza un feed RSS público por pilar. No importa contenido privado ni publica.",
        inputSchema: { feed: z.unknown() },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ feed }, extra) => {
        authFromExtra(extra, "notes:write", writeNotesRoles);
        const parsed = editorialFeedSchema.parse(feed);
        await activeEditorialStore.saveFeed(parsed);
        return textResult({ feed: parsed, saved: true });
      },
    );
    registerTool(
      "actualizar_radar_editorial",
      {
        title: "Actualizar radar editorial",
        description:
          "Lee feeds públicos configurados y persiste candidatos con fuentes y estado de evidencia/visual para revisión independiente. Nunca publica.",
        inputSchema: {},
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async (_input, extra) => {
        authFromExtra(extra, "notes:write", writeNotesRoles);
        return textResult(await radar.refresh());
      },
    );
    registerTool(
      "guardar_candidato_evergreen",
      {
        title: "Guardar candidato editorial evergreen",
        description:
          "Agrega al banco un tema no dependiente de fecha después de aportar fuentes fiables, hechos verificados, fecha de revalidación y revisión de procedencia/crédito/correspondencia visual. No crea borradores ni publica.",
        inputSchema: { candidate: z.unknown() },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ candidate }, extra) => {
        authFromExtra(extra, "notes:write", writeNotesRoles);
        return textResult(await radar.addEvergreen(candidate));
      },
    );
    registerTool(
      "listar_radar_editorial",
      {
        title: "Listar candidatos del radar editorial",
        description:
          "Muestra candidatos persistidos junto a fuentes, hechos declarados y evidencia visual; Dot/GPT debe revisar independientemente antes de redactar.",
        inputSchema: { limit: z.number().int().min(1).max(100).default(30) },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ limit }, extra) => {
        authFromExtra(extra, "notes:read", readNotesRoles);
        return textResult(await radar.list(limit));
      },
    );
  }
  registerTool(
    "obtener_catalogo_editorial",
    {
      title: "Consultar catálogo y criterios editoriales",
      description:
        "Devuelve la pauta data-driven de pilares, formatos, fuentes y criterios de selección de Afterstage. Separa familias editoriales de guías de publicación y estilos visuales.",
      inputSchema: {},
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      return textResult(editorialCatalogStore ? await editorialCatalogStore.get() : editorialCatalog);
    },
  );
  registerTool(
    "rankear_pool_editorial",
    {
      title: "Evaluar pool candidato editorial",
      description:
        "Evalúa candidatos con datos y fuentes aportados; devuelve elegibilidad y prioridad dinámica. No crea borradores ni publica. Cada candidato requiere fuente primaria, hechos verificados y procedencia visual cuando corresponde.",
      inputSchema: { candidates: z.array(z.unknown()).max(100) },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ candidates }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      return textResult({ catalogVersion: editorialCatalog.version, candidates: rankEditorialCandidates(candidates) });
    },
  );
  registerTool(
    "buscar_novedades_semana",
    {
      title: "Buscar y ordenar novedades musicales recientes",
      description:
        "Consulta fuentes activas de AfterStage y Google News RSS. Resuelve enlaces del agregador hacia páginas públicas del medio, extrae solo evidencia pública limitada y descarta fuentes inaccesibles o sin datos concretos antes del ranking. Agrupa el mismo hecho y prioriza con Gemini hasta diez novedades; si no logra verificar evidencia, devuelve historias vacías. Cada historia devuelve itemIds, fuentes, prioridad y motivo. El modo de respaldo no equivale a curaduría. No publica ni crea borradores; pasá los itemIds de una sola historia a generar_borrador_novedad para guardarla.",
      inputSchema: {
        query: z.string().trim().min(1).max(180).default("música Argentina"),
        days: z.number().int().min(1).max(14).default(7),
        limit: z.number().int().min(1).max(10).default(10),
      },
      outputSchema: aiNewsWeeklyOutputSchema,
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, days, limit }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult(await aiNews!.discoverWeekly(query, days, limit));
    },
  );
  registerTool(
    "estado_automatizacion_novedades",
    {
      title: "Ver la pauta y el estado de la automatización editorial",
      description:
        "Muestra la pauta y la última corrida. El feed diario se publica automáticamente con un original elegible; la historia queda como borrador.",
      inputSchema: {},
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({
        enabled: true,
        cadence: "1_feed_daily_plus_1_story_draft_daily",
        day: "daily",
        time: "09:00",
        feedDraftsPerDay: 1,
        feedDraftsPerWeek: 7,
        feedDays: ["daily"],
        feedTime: "09:00",
        dailyStoryDrafts: 1,
        storyTime: "09:30",
        timeZone: "America/Argentina/Buenos_Aires",
        action: "publish_feed_and_create_story_draft",
        autoPublish: true,
        feedRetryTimes: ["09:15", "14:15"],
        feedRequiresEligibleVisual: true,
        lastRun: splitEditorialAutomationRuns((await aiNews!.weeklyAutomationStatus()) ?? []),
      });
    },
  );
  registerTool(
    "crear_paquete_novedad_gemini",
    {
      title: "Crear nota y copys desde una noticia seleccionada",
      description:
        "Usa Gemini para crear en una sola llamada un paquete editorial (nota, bajada, Instagram, historias y recomendación visual) basado solo en las fuentes seleccionadas. Devuelve contenido para revisión; no guarda ni publica automáticamente.",
      inputSchema: {
        query: z.string().trim().min(1).max(180),
        itemIds: z.array(z.string().uuid()).min(1).max(10),
        instructions: z.string().max(3000).optional(),
      },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, itemIds, instructions }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ copy: await aiNews!.createPackageFromItems(query, itemIds, instructions) });
    },
  );
  if (media) {
    registerTool(
      "iniciar_carga_multipart_media",
      {
        title: "Iniciar carga privada de medios",
        description:
          "Reserva cuota y crea o reanuda una sesión multipart privada ligada a tu usuario y a una nota. Las partes se suben al gateway; el resultado queda en cuarentena hasta escaneo limpio.",
        inputSchema: {
          contentId: z.string().uuid(),
          contentType: z.enum([
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif",
            "video/mp4",
            "video/quicktime",
            "video/webm",
          ]),
          size: z.number().int().positive(),
          idempotencyKey: z
            .string()
            .trim()
            .min(8)
            .max(128)
            .regex(/^[A-Za-z0-9._:-]+$/),
        },
        outputSchema: z.object({
          assetId: z.string(),
          uploadId: z.string(),
          grant: z.string(),
          key: z.string(),
          partSize: z.number(),
          partCount: z.number(),
          expiresAt: z.number(),
          uploadUrlTemplate: z.string(),
          partUploadMode: z.enum(["gateway", "presigned"]).optional(),
          reused: z.boolean().optional(),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ contentId, contentType, size, idempotencyKey }, extra) => {
        const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
        await manager.required(contentId);
        return textResult(
          await media.createMultipartSession(actor.userId, contentId, { contentType, size, idempotencyKey }),
        );
      },
    );
    registerTool(
      "reanudar_carga_multipart_media",
      {
        title: "Reanudar carga multipart",
        description:
          "Renueva el grant y lista las partes confirmadas de una carga privada propia para continuar desde la parte pendiente.",
        inputSchema: { assetId: z.string().uuid() },
        outputSchema: z.object({
          assetId: z.string(),
          uploadId: z.string(),
          grant: z.string(),
          key: z.string(),
          partSize: z.number(),
          partCount: z.number(),
          expiresAt: z.number(),
          uploadUrlTemplate: z.string(),
          partUploadMode: z.enum(["gateway", "presigned"]).optional(),
          status: z.string(),
          parts: z.array(
            z.object({
              partNumber: z.number(),
              etag: z.string(),
              size: z.number(),
              sha256: z.string(),
              uploadedAt: z.string(),
            }),
          ),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ assetId }, extra) => {
        const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
        return textResult(await media.resumeMultipartSession(assetId, actor.userId));
      },
    );
    registerTool(
      "firmar_parte_carga_multipart_media",
      {
        title: "Firmar una parte de carga multipart",
        description:
          "Devuelve una URL de vida corta para una parte de una carga propia, ligada a su tamaño y SHA-256; no expone credenciales S3.",
        inputSchema: {
          assetId: z.string().uuid(),
          partNumber: z.number().int().min(1).max(10_000),
          sha256: z.string().regex(/^[a-f0-9]{64}$/i),
        },
        outputSchema: z.object({
          url: z.string().url(),
          headers: z.record(z.string(), z.string()),
          expiresAt: z.number(),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ assetId, partNumber, sha256 }, extra) => {
        const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
        return textResult(await media.presignMultipartPart(assetId, actor.userId, partNumber, sha256));
      },
    );
    registerTool(
      "completar_carga_multipart_media",
      {
        title: "Completar y analizar medio",
        description:
          "Completa la sesión propia, transmite el objeto de cuarentena al escáner configurado y solo devuelve una URL pública si el resultado es CLEAN.",
        inputSchema: { assetId: z.string().uuid() },
        outputSchema: z.object({
          id: z.string(),
          mediaAssetId: z.string(),
          storage: z.enum(["r2", "s3"]),
          key: z.string(),
          url: z.string(),
          mediaType: z.enum(["image", "video"]),
          altText: z.string(),
          credit: z.string(),
        }),
        annotations: { destructiveHint: false, idempotentHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ assetId }, extra) => {
        const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
        return textResult(await media.completeMultipartUpload(assetId, actor.userId));
      },
    );
    registerTool(
      "abortar_carga_multipart_media",
      {
        title: "Abortar carga multipart",
        description:
          "Aborta o elimina de cuarentena una carga multipart propia que todavía no fue promovida como limpia.",
        inputSchema: { assetId: z.string().uuid() },
        outputSchema: z.object({ aborted: z.literal(true) }),
        annotations: { destructiveHint: true, idempotentHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
      },
      async ({ assetId }, extra) => {
        const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
        await media.abortMultipartUpload(assetId, actor.userId);
        return textResult({ aborted: true });
      },
    );
  }

  registerTool(
    "generar_borrador_novedad",
    {
      title: "Generar y guardar un borrador de Instagram a partir del radar",
      description:
        "Recibe los itemIds de una sola historia y guarda un borrador con Gemini. Con dailyDelivery reserva el cupo diario compartido con el planificador, que podrá publicarlo. Sin esa opción queda para revisión. Nunca publica directamente.",
      inputSchema: {
        query: z.string().trim().min(1).max(180),
        itemIds: z.array(z.string().uuid()).min(1).max(10),
        instructions: z.string().max(2000).optional(),
        dailyDelivery: z
          .boolean()
          .optional()
          .describe("Reservar el único cupo diario compartido con el planificador. Guarda un borrador para esa cola."),
      },
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        status: z.enum(contentStatuses),
        instagramCopy: z.string(),
        source: z.string(),
        imageStatus: z.enum(["review-pending", "visual-pending", "real-photo-pending"]),
        reused: z.boolean(),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, itemIds, instructions, dailyDelivery }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      const ids = [...new Set(itemIds)].sort();
      const day = argentinaEditorialDate(new Date()).date;
      const key = dailyDelivery
        ? `weekly-news:${day}`
        : "mcp-editorial-news:" +
          createHash("sha256")
            .update(JSON.stringify([actor.userId, ids]))
            .digest("hex");
      const response = (item: ContentItem, reused: boolean) =>
        textResult({
          id: item.id,
          title: item.title,
          status: item.status,
          instagramCopy: item.instagramCopy,
          source: item.source,
          imageStatus: item.requiresRealPhoto
            ? "real-photo-pending"
            : item.assets.length
              ? "review-pending"
              : "visual-pending",
          reused,
        });
      const existing = await manager.store.findByIdempotencyKey(key);
      if (existing) return response(existing, true);
      const create = async () => {
        const news = await aiNews!.prepareSelectedFeedDraft(query, ids, instructions);
        if (dailyDelivery && isPreparationOnlyStory(news.title))
          throw new Error("Esta noticia fue solicitada solo para preparar y no entra en la cola diaria");
        const notes = [
          "Borrador generado con Gemini desde el radar. Requiere revisión editorial; no está publicado ni programado.",
          `Estándares editoriales usados: revisión ${news.publicationStandardsRevision ?? 0}.`,
          news.suggestedImageUrl ? "Imagen sugerida (revisar crédito y uso): " + news.suggestedImageUrl : "",
          news.pressKitUrl ? "Material de prensa original: " + news.pressKitUrl : "",
        ]
          .filter(Boolean)
          .join(" ");
        const template = await templates.findBySlug("noticia-musical");
        const values: Record<string, string> = {
          headline: news.title,
          summary: news.summary,
          context: news.summary,
          source: news.sourceLabel,
        };
        const compatibleTemplate =
          template?.status === "published" &&
          template.channels.includes("instagram") &&
          Boolean(values[template.slides[0]?.titleField ?? "headline"]) &&
          template.fields.every(
            (field) =>
              (values[field.key]?.length ?? 0) <= field.maxLength && (!field.required || Boolean(values[field.key])),
          );
        const eligiblePhoto =
          news.photo &&
          (!dailyDelivery ||
            [news.photo, ...(news.additionalPhotos ?? [])].every((image) =>
              ["instagram", "commercial", "adaptation", "platform_sublicense"].every((use) =>
                image.photoRights.allowedUses.includes(use as (typeof image.photoRights.allowedUses)[number]),
              ),
            ))
            ? news.photo
            : null;
        if (
          dailyDelivery &&
          (!compatibleTemplate ||
            news.summary.trim().length < 20 ||
            news.instagramCopy.trim().length < 20 ||
            news.carouselSlides.some((slide) => slide.body.trim().length < 20) ||
            !/https:\/\//i.test(news.source))
        ) {
          throw new Error("La selección diaria necesita una fuente y contenido editorial verificables");
        }
        const post =
          template && compatibleTemplate && eligiblePhoto
            ? await manager.prepareEditorialPressGraphic(
                template,
                { ...news, idempotencyKey: key, notes },
                eligiblePhoto,
                news.additionalPhotos,
              )
            : template && compatibleTemplate && dailyDelivery
              ? await manager.prepareEditorialGraphic(
                  template,
                  {
                    title: news.title,
                    summary: news.summary,
                    instagramCopy: news.instagramCopy,
                    source: news.source,
                    tags: [...news.tags, "automatización diaria", "editorial-original"],
                    notes: "Gráfica editorial original preparada para la cola diaria compartida.",
                    idempotencyKey: key,
                  },
                  [
                    { eyebrow: "EL DATO", title: news.title, body: news.summary },
                    ...news.carouselSlides.map((slide) => ({ eyebrow: "CONTEXTO", ...slide })),
                  ],
                  "jpeg",
                )
              : template && compatibleTemplate
                ? await manager.prepareEditorialGraphic(
                    template,
                    {
                      title: news.title,
                      summary: news.summary,
                      instagramCopy: news.instagramCopy,
                      source: news.source,
                      tags: [...news.tags, "Foto real pendiente"],
                      notes:
                        notes +
                        " Foto real, afiche oficial o tapa pendiente. El carrusel no se puede aprobar ni publicar hasta adjuntar y revisar un original válido.",
                      idempotencyKey: key,
                    },
                    news.carouselSlides.map((slide, index) => ({
                      eyebrow: index === 0 ? "EL DATO" : "CONTEXTO",
                      title: slide.title,
                      body: slide.body,
                    })),
                    "jpeg",
                    true,
                  )
                : await manager.create({
                    title: news.title,
                    summary: news.summary,
                    body: news.body,
                    instagramCopy: news.instagramCopy,
                    tags: [...news.tags, "Foto real pendiente"],
                    source: news.source,
                    type: "post",
                    status: "draft",
                    channels: ["instagram"],
                    author: "Afterstage",
                    notes:
                      notes +
                      " Foto real pendiente. No aprobar ni publicar hasta adjuntar y revisar un original válido.",
                    requiresRealPhoto: true,
                    idempotencyKey: key,
                  });
        return post;
      };
      const post = dailyDelivery ? await aiNews!.claimDailySelection(day, create) : await create();
      return response(post, false);
    },
  );
  registerTool(
    "listar_fuentes_novedades",
    {
      title: "Listar fuentes de novedades",
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ sources: await aiNews!.listSources() });
    },
  );
  registerTool(
    "guardar_fuente_novedades",
    {
      title: "Guardar fuente de novedades",
      description:
        "Configura una fuente HTTPS pública RSS/Atom o HTML. Los feeds se extraen automáticamente; HTML permite patrones opcionales.",
      inputSchema: sourceInputSchema,
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ source: await aiNews!.saveSource(input) });
    },
  );
  registerTool(
    "eliminar_fuente_novedades",
    {
      title: "Eliminar fuente de novedades",
      inputSchema: { id: z.string().uuid() },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ id, removed: await aiNews!.removeSource(id) });
    },
  );
  registerTool(
    "scrapear_novedades",
    {
      title: "Scrapear novedades musicales",
      inputSchema: { sourceId: z.string().uuid().optional() },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ sourceId }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ items: await aiNews!.scrape(sourceId) });
    },
  );
  registerTool(
    "listar_novedades_scrapeadas",
    {
      title: "Listar novedades scrapeadas",
      inputSchema: { topic: z.string().max(80).optional(), limit: z.number().int().min(1).max(200).optional() },
      outputSchema: z.object({ items: z.array(aiNewsItemOutputSchema) }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ topic, limit }, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ items: await aiNews!.listItems(topic, limit) });
    },
  );
  registerTool(
    "analizar_novedades_gemini",
    {
      title: "Analizar novedades con Gemini",
      inputSchema: { topic: z.string().min(1).max(80), itemIds: z.array(z.string().uuid()).max(100).optional() },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ topic, itemIds }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ analysis: await aiNews!.analyze(topic, itemIds) });
    },
  );
  registerTool(
    "crear_copy_gemini",
    {
      title: "Crear copy con Gemini",
      inputSchema: {
        analysis: aiAnalysisSchema,
        format: z.enum(["post", "stories", "both"]).optional(),
        instructions: z.string().max(3000).optional(),
      },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ analysis, format, instructions }, extra) => {
      authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!aiNews) aiNewsUnavailable();
      return textResult({ copy: await aiNews!.createCopy(analysis, format, instructions) });
    },
  );

  const requireInstagramAdmin = (extra: McpExtra, scope: "notes:read" | "notes:write") =>
    authFromExtra(extra, scope, ["admin"]);
  const instagramItemsOutput = z.object({ items: z.array(z.record(z.string(), z.unknown())) });
  registerTool(
    "instagram_listar_conversaciones",
    {
      title: "Leer conversaciones de Instagram",
      description: "Lista conversaciones recientes del inbox profesional conectado.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(25) },
      outputSchema: instagramItemsOutput,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ limit }, extra) => {
      requireInstagramAdmin(extra, "notes:read");
      if (!instagramService) throw new Error("La integración de Instagram no está configurada");
      return textResult({ items: await instagramService.listConversations(limit) });
    },
  );
  registerTool(
    "instagram_leer_mensajes",
    {
      title: "Leer mensajes de Instagram",
      description: "Lee los mensajes de una conversación del inbox profesional conectado.",
      inputSchema: {
        conversationId: z.string().trim().min(1).max(180),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: instagramItemsOutput,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ conversationId, limit }, extra) => {
      requireInstagramAdmin(extra, "notes:read");
      if (!instagramService) throw new Error("La integración de Instagram no está configurada");
      return textResult({ items: await instagramService.listMessages(conversationId, limit) });
    },
  );
  registerTool(
    "instagram_responder_mensaje",
    {
      title: "Responder un mensaje de Instagram",
      description:
        "Envía un mensaje de texto a una persona que ya inició una conversación con Afterstage. Requiere una idempotencyKey única; al reintentar el mismo envío, reutilizá la clave para no duplicarlo. Una operación cuyo resultado externo sea incierto queda pendiente y no se reenvía automáticamente.",
      inputSchema: {
        recipientId: z.string().trim().min(1).max(180),
        message: z.string().trim().min(1).max(1000),
        idempotencyKey: idempotencyKeySchema,
      },
      outputSchema: z.object({ recipientId: z.string(), messageId: z.unknown().nullable() }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ recipientId, message, idempotencyKey }, extra) => {
      const actor = requireInstagramAdmin(extra, "notes:write");
      if (!instagramService) throw new Error("La integración de Instagram no está configurada");
      return textResult(
        await runMcpIdempotentOperation(
          press,
          actor.userId,
          "instagram-send-message",
          idempotencyKey,
          { recipientId, message },
          () => instagramService.sendMessage(recipientId, message),
        ),
      );
    },
  );
  registerTool(
    "instagram_listar_comentarios",
    {
      title: "Leer comentarios de Instagram",
      description: "Lista comentarios de una publicación de Afterstage.",
      inputSchema: { mediaId: z.string().trim().min(1).max(180), limit: z.number().int().min(1).max(100).default(100) },
      outputSchema: instagramItemsOutput,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ mediaId, limit }, extra) => {
      requireInstagramAdmin(extra, "notes:read");
      if (!instagramService) throw new Error("La integración de Instagram no está configurada");
      return textResult({ items: await instagramService.listComments(mediaId, limit) });
    },
  );
  registerTool(
    "instagram_responder_comentario",
    {
      title: "Responder un comentario de Instagram",
      description:
        "Publica una respuesta a un comentario en una publicación de Afterstage. Requiere una idempotencyKey única; al reintentar el mismo envío, reutilizá la clave para no duplicarlo. Una operación cuyo resultado externo sea incierto queda pendiente y no se reenvía automáticamente.",
      inputSchema: {
        commentId: z.string().trim().min(1).max(180),
        message: z.string().trim().min(1).max(2200),
        idempotencyKey: idempotencyKeySchema,
      },
      outputSchema: z.object({ commentId: z.string(), replyId: z.unknown().nullable() }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ commentId, message, idempotencyKey }, extra) => {
      const actor = requireInstagramAdmin(extra, "notes:write");
      if (!instagramService) throw new Error("La integración de Instagram no está configurada");
      return textResult(
        await runMcpIdempotentOperation(
          press,
          actor.userId,
          "instagram-reply-comment",
          idempotencyKey,
          { commentId, message },
          () => instagramService.replyToComment(commentId, message),
        ),
      );
    },
  );
  registerTool(
    "instagram_like_comentario",
    {
      title: "Dar Me gusta a un comentario de Instagram",
      description: "Marca con Me gusta un comentario de la cuenta profesional conectada.",
      inputSchema: { commentId: z.string().trim().min(1).max(180) },
      outputSchema: z.object({ commentId: z.string(), liked: z.boolean() }),
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ commentId }, extra) => {
      requireInstagramAdmin(extra, "notes:write");
      if (!instagramService) throw new Error("La integración de Instagram no está configurada");
      return textResult(await instagramService.likeComment(commentId));
    },
  );
  registerTool(
    "listar_colaboradores_confiables_instagram",
    {
      title: "Listar colaboradores confiables de Instagram",
      description: "Lista cuentas cuyas invitaciones de colaboración pueden aceptarse automáticamente.",
      inputSchema: {},
      outputSchema: z.object({
        accounts: z.array(
          z.object({ username: z.string(), createdAt: z.string(), createdBy: z.string(), updatedAt: z.string() }),
        ),
      }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      requireInstagramAdmin(extra, "notes:read");
      if (!instagramTrustedCollaborators) throw new Error("La lista de cuentas confiables no está configurada");
      return textResult({ accounts: await instagramTrustedCollaborators.list() });
    },
  );
  registerTool(
    "agregar_colaborador_confiable_instagram",
    {
      title: "Agregar colaborador confiable de Instagram",
      description: "Agrega un @usuario a la lista de cuentas cuyas colaboraciones pueden aceptarse automáticamente.",
      inputSchema: { username: z.string().trim().min(1).max(100) },
      outputSchema: z.object({
        username: z.string(),
        createdAt: z.string(),
        createdBy: z.string(),
        updatedAt: z.string(),
      }),
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ username }, extra) => {
      const actor = requireInstagramAdmin(extra, "notes:write");
      if (!instagramTrustedCollaborators) throw new Error("La lista de cuentas confiables no está configurada");
      return textResult(await instagramTrustedCollaborators.add(username, actor.userId));
    },
  );
  registerTool(
    "quitar_colaborador_confiable_instagram",
    {
      title: "Quitar colaborador confiable de Instagram",
      description: "Quita un @usuario de la lista autorizada para aceptación automática.",
      inputSchema: { username: z.string().trim().min(1).max(100) },
      outputSchema: z.object({ username: z.string(), removed: z.boolean() }),
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ username }, extra) => {
      requireInstagramAdmin(extra, "notes:write");
      if (!instagramTrustedCollaborators) throw new Error("La lista de cuentas confiables no está configurada");
      const normalized = username.trim().replace(/^@/, "").toLowerCase();
      return textResult({ username: normalized, removed: await instagramTrustedCollaborators.remove(normalized) });
    },
  );

  const canAccessOtherAuthorVoice = (rolesForUser: readonly string[]) =>
    rolesForUser.some((role) => ["admin", "editor", "auditor"].includes(role));
  const resolveVoiceAuthorId = (actor: ReturnType<typeof authFromExtra>, requestedAuthorId?: string) => {
    const authorId = requestedAuthorId?.trim() || actor.userId;
    if (authorId !== actor.userId && !canAccessOtherAuthorVoice(actor.roles)) {
      throw new Error("Solo podés gestionar la voz editorial de tu propio usuario");
    }
    return authorId;
  };
  const publicEditorialVoice = (authorId: string, voice: Awaited<ReturnType<EditorialVoiceRepository["get"]>>) => ({
    configured: Boolean(voice && (voice.guide.trim() || voice.examples.length)),
    authorId,
    guide: voice?.guide ?? "",
    examples: voice?.examples ?? [],
    revision: voice?.revision ?? 0,
    createdAt: voice?.createdAt ?? null,
    updatedAt: voice?.updatedAt ?? null,
    updatedBy: voice?.updatedBy ?? null,
  });

  registerTool(
    "obtener_voz_notero",
    {
      title: "Obtener voz editorial del notero",
      description:
        "Consulta la guía editorial opcional de un notero: tono, lenguaje, acento, criterios y ejemplos. Si no está configurada, devuelve configured=false para que el agente escriba con las reglas generales.",
      inputSchema: { authorId: z.string().trim().min(1).max(180).optional() },
      outputSchema: editorialVoiceOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["voice:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ authorId }, extra) => {
      const actor = authFromExtra(extra, "voice:read", readEditorialVoiceRoles);
      const targetAuthorId = resolveVoiceAuthorId(actor, authorId);
      return textResult(publicEditorialVoice(targetAuthorId, await editorialVoice.get(targetAuthorId)));
    },
  );

  registerTool(
    "actualizar_voz_notero",
    {
      title: "Actualizar voz editorial del notero",
      description:
        "Guarda o reemplaza una guía editorial opcional en lenguaje natural. No es obligatoria para crear notas; una guía vacía y sin ejemplos la deja sin configurar.",
      inputSchema: {
        authorId: z.string().trim().min(1).max(180).optional(),
        ...editorialVoiceInputSchema.shape,
      },
      outputSchema: editorialVoiceOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["voice:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ authorId, guide, examples }, extra) => {
      const actor = authFromExtra(extra, "voice:write", writeEditorialVoiceRoles);
      const targetAuthorId = resolveVoiceAuthorId(actor, authorId);
      const voice = await editorialVoice.upsert(targetAuthorId, { guide, examples }, actor.userId);
      return textResult(publicEditorialVoice(targetAuthorId, voice));
    },
  );

  registerTool(
    "obtener_nota",
    {
      title: "Obtener nota",
      description: "Recupera el contenido completo de una nota editorial específica por su ID.",
      inputSchema: { id: z.string().trim().min(1).max(180) },
      outputSchema: noteOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      const item = await manager.required(id);
      return textResult({ ...publicNote(item), instagramPhotoRights: instagramPhotoRightsReadiness(item) });
    },
  );

  registerTool(
    "listar_notas",
    {
      title: "Listar notas",
      description: "Busca notas editoriales del workspace de Afterstage.",
      inputSchema: {
        query: z.string().max(200).default(""),
        status: z.enum(contentStatuses).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: notesOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, status, limit }, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      const candidates = await manager.search(query, status);
      return textResult({ notes: candidates.slice(0, limit).map(publicNote), total: candidates.length, limit });
    },
  );

  registerTool(
    "consultar_borradores",
    {
      title: "Consultar borradores",
      description:
        "Devuelve los borradores editoriales del workspace para revisar su contenido antes de avanzar el flujo.",
      inputSchema: {
        query: z.string().max(200).default(""),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: notesOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, limit }, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      const candidates = await manager.search(query, "draft");
      return textResult({ notes: candidates.slice(0, limit).map(publicNote), total: candidates.length, limit });
    },
  );

  registerTool(
    "listar_cola_revision_ia",
    {
      title: "Listar cola de revisión editorial IA",
      description:
        "Lista candidatos diarios de feed e historias con vista previa completa y revisión/versionado actual. Filtrá por feed o story para consultar colas separadas; omitir type devuelve ambas. La cola incluye candidatos pendientes y decisiones recientes para que el supervisor detecte rechazo, obsolescencia o reintentos. Solo lectura; no avanza estados ni publica.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(50), type: z.enum(["feed", "story"]).optional() },
      outputSchema: z.object({
        candidates: z.array(z.unknown()),
        total: z.number().int().nonnegative(),
        limit: z.number(),
      }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ limit, type }, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      const candidates = await manager.listDailyEditorialReviewQueue(limit, type);
      return textResult({ candidates, total: candidates.length, limit });
    },
  );

  registerTool(
    "preparar_borrador_instagram_revision_ia",
    {
      title: "Generar preview Instagram en el borrador existente",
      description:
        "Renderiza una plantilla publicada sobre el mismo borrador Instagram con foto y trazabilidad ya guardadas. No crea otra nota, no cambia el estado y no aprueba derechos ni contenido. El preview devuelve el mismo ID y URLs renderizadas; ante un cambio concurrente exige volver a leer el borrador.",
      inputSchema: {
        id: z.string().uuid(),
        templateId: z.string().trim().min(1).max(120),
        data: z.record(z.string(), z.string().max(500)),
        expectedUpdatedAt: z.string().datetime(),
      },
      outputSchema: noteMutationOutputSchema.extend({
        assets: z.array(z.unknown()),
        socialSlides: z.array(z.unknown()).optional(),
        socialRenderedAt: z.string().nullable().optional(),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, templateId, data, expectedUpdatedAt }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const template = await templates.get(templateId);
      if (!template) throw new Error("No se encontró la plantilla seleccionada");
      const item = await manager.prepareExistingInstagramDraft(id, template, data, expectedUpdatedAt);
      return textResult({ ...publicNote(item), updatedBy: actor.userId });
    },
  );

  registerTool(
    "incorporar_borrador_revision_ia",
    {
      title: "Incorporar borrador existente a revisión IA",
      description:
        "Enrola el mismo preview, sin duplicarlo ni mover su estado, en la cola diaria normal o en la cola extra de Instagram. Exige preview actual, foto y evidencia trazables, ausencia de IDs remotos y revisión/versionado vigente. La vía normal usa el scheduler diario; la vía extra requiere luego el programador extra y su cupo/separación habituales.",
      inputSchema: {
        id: z.string().uuid(),
        day: z.string().date(),
        dayType: z.enum(["normal", "extra"]),
        expectedUpdatedAt: z.string().datetime(),
      },
      outputSchema: noteMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, day, dayType, expectedUpdatedAt }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const item = await manager.admitExistingDraftToEditorialReview({ id, day, dayType, expectedUpdatedAt });
      return textResult({ ...publicNote(item), updatedBy: actor.userId });
    },
  );

  registerTool(
    "revisar_derechos_foto_ia_instagram",
    {
      title: "Dictaminar derechos de foto con IA",
      description:
        "Registra como IA un dictamen independiente sobre la fotografía, licencia, evidencia, crédito y contexto del borrador. Antes de aprobar, inspeccioná la imagen y la evidencia de origen/terminos; confirmá que sea real, pertinente, que no se presente archivo como actualidad y que la licencia permita Instagram, uso comercial, adaptación y sublicencia técnica a Meta. Si no podés comprobarlo, rechazá. No declares permiso inexistente ni simules una revisión humana. Requiere el gate editorial activo, ID de versión updatedAt y clave idempotente; no cambia el estado editorial ni publica.",
      inputSchema: {
        publicationId: z.string().uuid(),
        slide: z.number().int().min(1).max(9),
        expectedUpdatedAt: z.string().datetime(),
        decision: z.enum(["approved", "rejected"]),
        relevanceNotes: z.string().trim().min(20).max(1000),
        isAuthenticPhotoVerified: z.boolean().default(false),
        contextVerified: z.boolean().default(false),
        isLicenseVerified: z.boolean().default(false),
        idempotencyKey: z
          .string()
          .trim()
          .min(8)
          .max(128)
          .regex(/^[A-Za-z0-9._:-]+$/),
      },
      outputSchema: z.object({
        publicationId: z.string(),
        slide: z.number(),
        decision: z.enum(["approved", "rejected"]),
        reviewerKind: z.literal("ai"),
        reviewedBy: z.string(),
        draftStatus: z.string(),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (
      {
        publicationId,
        slide,
        expectedUpdatedAt,
        decision,
        relevanceNotes,
        isAuthenticPhotoVerified,
        contextVerified,
        isLicenseVerified,
        idempotencyKey,
      },
      extra,
    ) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const updated = await manager.reviewInstagramPhotoAsAi({
        publicationId,
        slideNumber: slide,
        reviewerId: actor.userId,
        decision,
        relevanceNotes,
        isAuthenticPhotoVerified,
        contextVerified,
        isLicenseVerified,
        expectedUpdatedAt,
        idempotencyKey,
      });
      log("info", "instagram_photo_ai_rights_reviewed", {
        correlationId,
        publicationId,
        slide,
        reviewerId: actor.userId,
        decision,
      });
      return textResult({
        publicationId,
        slide,
        decision,
        reviewerKind: "ai",
        reviewedBy: `ai:${actor.userId}`,
        draftStatus: updated.status,
      });
    },
  );

  registerTool(
    "resolver_revision_ia",
    {
      title: "Resolver revisión editorial IA",
      description:
        "Actuá como segundo control editorial independiente de Gemini. Contrastá cada afirmación con fuentes fiables; verificá novedad/duplicado, pertinencia y realidad del visual, estilo/estándares, formato/copy y riesgos. Un visual puede venir de un medio, archivo propio autorizado, licencia compatible o material legítimo de difusión: no exijas que toda imagen provenga del canal oficial ni aprobación humana individual. Conservá crédito y contexto; no presentes archivo como hecho actual ni inventes permisos. Ante incertidumbre, rechazá con motivo concreto y dejá que el flujo elija reserva o regenere; nunca publiques para llenar cuota. Si todo pasa, aceptar registra el dictamen para que el scheduler normal publique. Requiere EDITORIAL_AI_REVIEW_ENABLED y rol editor/admin. La decisión se ata a la revisión esperada; reintentos exactos con la misma clave son idempotentes, y revisiones viejas o decisiones contradictorias se rechazan.",
      inputSchema: {
        id: z.string().uuid(),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        decision: z.enum(["accepted", "rejected"]),
        reason: z.string().trim().min(10).max(1000),
        idempotencyKey: z
          .string()
          .trim()
          .min(8)
          .max(128)
          .regex(/^[A-Za-z0-9._:-]+$/),
      },
      outputSchema: z.object({
        id: z.string().uuid(),
        status: z.enum(contentStatuses),
        decision: z.enum(["accepted", "rejected"]),
        revision: z.string(),
        reason: z.string(),
        reviewedBy: z.string(),
        reviewedAt: z.string().datetime(),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, expectedRevision, decision, reason, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const item = await manager.reviewDailyEditorialCandidate({
        id,
        expectedRevision,
        decision,
        reason,
        reviewerId: actor.userId,
        idempotencyKey,
      });
      log("info", "editorial_ai_review_recorded", {
        correlationId: `editorial-ai-review:${id}:${expectedRevision}`,
        publicationId: id,
        revision: expectedRevision,
        decision,
        reviewerId: actor.userId,
      });
      return textResult({
        id: item.id,
        status: item.status,
        decision: item.editorialAiReview!.decision,
        revision: item.editorialAiReview!.revision,
        reason: item.editorialAiReview!.reason,
        reviewedBy: item.editorialAiReview!.reviewerId,
        reviewedAt: item.editorialAiReview!.reviewedAt,
      });
    },
  );

  registerTool(
    "analizar_crecimiento_instagram",
    {
      title: "Analizar crecimiento de Instagram",
      description:
        "Compara publicaciones por formato y edad de la lectura. Los datos ausentes son null. Incluye cambios de seguidores cuando existen lecturas comparables.",
      inputSchema: {
        days: z.number().int().min(1).max(35).default(30),
        limit: z.number().int().min(1).max(100).default(50),
        pillar: z.string().trim().min(1).max(120).optional(),
        topic: z.string().trim().min(1).max(160).optional(),
        format: z.enum(["article", "post", "carousel", "reel", "story"]).optional(),
        city: z.string().trim().min(1).max(120).optional(),
        audienceAge: z.string().trim().min(1).max(80).optional(),
        dayType: z.enum(["normal", "extra"]).optional(),
        placement: z.enum(["feed", "story"]).optional(),
      },
      outputSchema: z.object({
        asOf: z.string(),
        days: z.number(),
        total: z.number(),
        items: z.array(z.unknown()),
        aggregates: z.array(z.unknown()),
        cohorts: z.array(z.unknown()),
        editorialReview: z.record(z.string(), z.unknown()),
        followers: z.record(z.string(), z.unknown()),
      }),
      annotations: { readOnlyHint: true },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: ["instagram:metrics"] }],
      },
    },
    async ({ days, limit, pillar, topic, format, city, audienceAge, dayType, placement }, extra) => {
      const actor = authFromExtra(extra, "instagram:metrics");
      if (
        !actor.roles.includes("admin") &&
        !actor.roles.includes("social") &&
        !actor.permissions.includes("instagram:metrics")
      )
        throw new Error("Se requiere permiso de métricas de Instagram");
      return textResult(
        await manager.instagramGrowth({ days, limit, pillar, topic, format, city, audienceAge, dayType, placement }),
      );
    },
  );

  registerTool(
    "obtener_estadisticas",
    {
      title: "Obtener estadísticas",
      description: "Resume el rendimiento de publicaciones y coberturas de la agenda editorial.",
      inputSchema: {},
      outputSchema: statisticsOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: ["notes:read", "agenda:read"] }],
      },
    },
    async (_input, extra) => {
      const actor = authFromExtra(extra, "notes:read", readNotesRoles);
      authFromExtra(extra, "agenda:read", readAgendaRoles);
      const canReadGrowth =
        actor.roles.includes("admin") ||
        actor.roles.includes("social") ||
        actor.permissions.includes("instagram:metrics");
      const [published, instagram, pressSnapshot] = await Promise.all([
        manager.store.list("published"),
        manager.instagramMetrics(),
        press.snapshot(),
      ]);
      const coverageReach = pressSnapshot.coverages.reduce((total, coverage) => total + coverage.reach, 0);
      return textResult({
        publications: {
          total: published.length,
          website: published.filter((item) => item.channels.includes("website")).length,
          instagramPublished: published.filter((item) => item.remoteIds.instagram).length,
          facebook: published.filter((item) => item.remoteIds.facebook).length,
          views: published.reduce((total, item) => total + (item.viewCount ?? 0), 0),
          instagramMetrics: instagram,
          ...(canReadGrowth ? { instagramGrowth: await manager.instagramGrowth({ days: 30, limit: 50 }) } : {}),
        },
        agenda: {
          events: pressSnapshot.events.length,
          coveredEvents: pressSnapshot.events.filter((event) => event.status === "covered").length,
          accreditations: pressSnapshot.accreditations.length,
          acceptedAccreditations: pressSnapshot.accreditations.filter((item) =>
            ["accepted", "attended", "coverage_sent"].includes(item.status),
          ).length,
          responses: pressSnapshot.accreditations.filter((item) => item.response.trim()).length,
          coverages: pressSnapshot.coverages.length,
          coverageReach,
        },
      });
    },
  );

  registerTool(
    "listar_agenda",
    {
      title: "Listar agenda editorial",
      description: "Consulta eventos, acreditaciones y coberturas de la agenda editorial de Afterstage.",
      inputSchema: {
        query: z.string().max(200).default(""),
        status: z.enum(eventStatuses).optional(),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: agendaOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, status, from, to, limit }, extra) => {
      authFromExtra(extra, "agenda:read", readAgendaRoles);
      const normalized = query.trim().toLowerCase();
      const fromMs = from ? Date.parse(from) : undefined;
      const toMs = to ? Date.parse(to) : undefined;
      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        throw new Error("El inicio del rango no puede ser posterior al final");
      }
      const snapshot = await press.snapshot();
      const candidates = snapshot.events
        .filter((event) => {
          if (status && event.status !== status) return false;
          if (
            normalized &&
            !`${event.name} ${event.artist} ${event.venue} ${event.city} ${event.notes}`
              .toLowerCase()
              .includes(normalized)
          )
            return false;
          const isCivilDate = (date: string) =>
            /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(date) &&
            (event.datePrecision === "civil" || event.datePrecision === undefined);
          const toComparableMs = (date: string) => {
            const parsed = Date.parse(date);
            if (!Number.isFinite(parsed) || !isCivilDate(date)) return parsed;
            const civilDay = date.slice(0, 10);
            if (fromMs !== undefined && toMs !== undefined) {
              const fromDay = new Date(fromMs).toISOString().slice(0, 10);
              const toDay = new Date(toMs).toISOString().slice(0, 10);
              if (civilDay < fromDay || civilDay > toDay) return parsed;
              return Math.max(fromMs, Math.min(toMs, parsed));
            }
            return parsed;
          };
          const occurrenceDates = [...(event.dates ?? []), event.startsAt]
            .filter((date): date is string => Boolean(date))
            .map(toComparableMs)
            .filter(Number.isFinite);
          const startsAtMs = occurrenceDates.length ? Math.min(...occurrenceDates) : undefined;
          const endsAtMs = event.endsAt
            ? Math.max(
                Date.parse(event.endsAt),
                ...(occurrenceDates.length ? occurrenceDates : [Date.parse(event.endsAt)]),
              )
            : occurrenceDates.length
              ? Math.max(...occurrenceDates)
              : undefined;
          const hasCivilSchedule = [...(event.dates ?? []), event.startsAt]
            .filter((date): date is string => Boolean(date))
            .some(isCivilDate);
          const isDiscreteSchedule = (event.dates ?? []).length > 1 || hasCivilSchedule;
          const hasExplicitRange = fromMs !== undefined || toMs !== undefined;
          if (!hasExplicitRange && status !== "covered" && eventScheduleExpired(event, Date.now())) return false;
          if (isDiscreteSchedule) {
            if (
              fromMs !== undefined &&
              toMs !== undefined &&
              !occurrenceDates.some((date) => date >= fromMs && date <= toMs)
            )
              return false;
            if (fromMs !== undefined && toMs === undefined && !occurrenceDates.some((date) => date >= fromMs))
              return false;
            if (toMs !== undefined && fromMs === undefined && !occurrenceDates.some((date) => date <= toMs))
              return false;
          } else {
            if (fromMs !== undefined && (endsAtMs === undefined || endsAtMs < fromMs)) return false;
            if (toMs !== undefined && (startsAtMs === undefined || startsAtMs > toMs)) return false;
            if (hasCivilSchedule && fromMs !== undefined && toMs !== undefined) {
              const day = [...(event.dates ?? []), event.startsAt]
                .filter((date): date is string => typeof date === "string" && isCivilDate(date))
                .map((date) => date.slice(0, 10))
                .sort()[0];
              if (day) {
                const fromDay = new Date(fromMs).toISOString().slice(0, 10);
                const toDay = new Date(toMs).toISOString().slice(0, 10);
                if (day < fromDay || day > toDay) return false;
              }
            }
          }
          return true;
        })
        .sort((left, right) => (left.startsAt ?? "9999").localeCompare(right.startsAt ?? "9999"));
      const events = candidates.slice(0, limit);
      const eventIds = new Set(events.map((event) => event.id));
      return textResult({
        events,
        accreditations: snapshot.accreditations.filter((item) => eventIds.has(item.eventId)),
        coverages: snapshot.coverages.filter((item) => item.eventId !== null && eventIds.has(item.eventId)),
        total: candidates.length,
        limit,
      });
    },
  );

  registerTool(
    "seleccion_semanal_agenda",
    {
      title: "Selección semanal de agenda musical",
      description:
        "Genera una selección útil de eventos próximos verificados, agrupada por zona y con fuentes, vigencia, deduplicación y candidatos visuales trazables. No publica contenido.",
      inputSchema: {
        zone: z.string().max(120).optional(),
        days: z.number().int().min(1).max(14).default(7),
        limit: z.number().int().min(1).max(30).default(12),
      },
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ zone, days, limit }, extra) => {
      authFromExtra(extra, "agenda:read", readWeeklyAgendaRoles);
      const [snapshot, external] = await Promise.all([press.snapshot(), eventsFeed.list()]);
      return textResult(
        createWeeklyMusicAgenda([...snapshot.events, ...external], {
          zone,
          days,
          limit,
          sourceDomains: parseMusicSourceDomains(),
          zones: parseMusicZones(),
        }),
      );
    },
  );

  registerTool(
    "crear_evento",
    {
      title: "Crear evento",
      description:
        "Agrega un recital, fecha o encuentro a la agenda editorial de Afterstage. Las solicitudes idénticas se deduplican; también podés enviar una idempotencyKey estable. Artista, fecha, venue, ciudad, coordenadas y género son obligatorios.",
      inputSchema: { ...mcpCreateEventSchema.shape, idempotencyKey: idempotencyKeySchema.optional() },
      outputSchema: eventOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ idempotencyKey, ...input }, extra) => {
      const actor = authFromExtra(extra, "agenda:write", ["admin", "press"]);
      const eventInput = mcpCreateEventSchema.parse(input);
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error("No se puede asegurar el reintento de esta operación ahora");
      const requestHash = createHmac("sha256", secret)
        .update(JSON.stringify({ action: "crear_evento", data: eventInput }))
        .digest("hex");
      const operationIdentity = idempotencyKey ? `key:${idempotencyKey}` : `payload:${requestHash}`;
      const operationKey = createHash("sha256").update(`mcp-event:${actor.userId}:${operationIdentity}`).digest("hex");
      const operation = await press.beginIdempotentOperation(operationKey, requestHash);
      if (operation.status === "conflict" || operation.status === "pending")
        throw new IdempotentOperationError(operation.status);
      if (operation.status === "completed")
        return textResult({
          ...(operation.result as { id: string }),
          createdBy: actor.userId,
          replayed: true,
        });
      const event = await press.createEvent(eventInput);
      const result = { id: event.id };
      await press.completeIdempotentOperation(operationKey, result);
      return textResult({ ...result, createdBy: actor.userId, replayed: false });
    },
  );

  registerTool(
    "gestionar_acreditacion",
    {
      title: "Gestionar acreditación",
      description:
        "Registra o actualiza una solicitud de acreditación de prensa. Para crear, podés enviar una idempotencyKey estable; si se omite, las solicitudes con el mismo contenido se deduplican. No envía correos automáticamente; el envío queda bajo una acción separada.",
      inputSchema: {
        action: z.enum(["crear", "actualizar"]).default("crear"),
        id: z.string().uuid().optional(),
        idempotencyKey: idempotencyKeySchema.optional(),
        eventId: z.string().uuid().optional(),
        contactId: z.string().uuid().nullable().optional(),
        subject: z.string().min(1).max(220).optional(),
        message: z.string().max(10000).optional(),
        status: z.enum(accreditationStatuses).optional(),
        sentAt: z.string().datetime().nullable().optional(),
        followUpAt: z.string().datetime().nullable().optional(),
        response: z.string().max(4000).optional(),
        deliverables: z.string().max(2000).optional(),
      },
      outputSchema: accreditationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ action, id, idempotencyKey, ...input }, extra) => {
      const actor = authFromExtra(extra, "agenda:write", ["admin", "press"]);
      const patch = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
      if (action === "crear") {
        const accreditationInput = accreditationSchema.parse(patch);
        const secret = process.env.JWT_SECRET;
        if (!secret) throw new Error("No se puede asegurar el reintento de esta operación ahora");
        const requestHash = createHmac("sha256", secret)
          .update(JSON.stringify({ action, data: accreditationInput }))
          .digest("hex");
        const operationIdentity = idempotencyKey ? `key:${idempotencyKey}` : `payload:${requestHash}`;
        const operationKey = createHash("sha256")
          .update(`mcp-accreditation:${actor.userId}:${operationIdentity}`)
          .digest("hex");
        const operation = await press.beginIdempotentOperation(operationKey, requestHash);
        if (operation.status === "conflict" || operation.status === "pending")
          throw new IdempotentOperationError(operation.status);
        if (operation.status === "completed")
          return textResult({
            ...(operation.result as { id: string; status: string }),
            managedBy: actor.userId,
            replayed: true,
          });
        const accreditation = await press.createAccreditation(accreditationInput);
        const result = { id: accreditation.id, status: accreditation.status };
        await press.completeIdempotentOperation(operationKey, result);
        return textResult({ ...result, managedBy: actor.userId, replayed: false });
      }
      if (!id) throw new Error("Falta el ID de la solicitud de acreditación");
      const accreditation = await press.updateAccreditation(id, patch);
      return textResult({ ...accreditation, managedBy: actor.userId });
    },
  );

  registerTool(
    "enviar_acreditacion",
    {
      title: "Enviar solicitud de acreditación",
      description:
        "Envía por email una solicitud de acreditación preparada. Requiere una clave estable para que los reintentos no dupliquen el envío.",
      inputSchema: {
        id: z.string().uuid(),
        idempotencyKey: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9._:-]+$/),
      },
      outputSchema: z.object({
        messageId: z.string(),
        dryRun: z.boolean(),
        accreditationId: z.string(),
        to: z.string().email(),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult(await press.sendAccreditation(id, false, { actorId: actor.userId, key: idempotencyKey }));
    },
  );

  registerTool(
    "actualizar_evento",
    {
      title: "Actualizar evento de prensa",
      description: "Actualiza solo los campos enviados de un evento y vuelve a validar sus fechas relacionadas.",
      inputSchema: { id: z.string().uuid(), ...eventSchema.partial().shape },
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...patch }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      if (!Object.keys(patch).length) throw new Error("Enviá al menos un campo para actualizar el evento");
      const event = await press.updateEvent(id, patch);
      if (!event) throw new Error("Evento no encontrado");
      return textResult(event);
    },
  );

  registerTool(
    "eliminar_evento",
    {
      title: "Eliminar evento de prensa",
      description: "Elimina un evento solo si no tiene acreditaciones ni coberturas vinculadas.",
      inputSchema: { id: z.string().uuid() },
      outputSchema: pressRemovalOutputSchema,
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult({ id, deleted: await press.remove("events", id) });
    },
  );

  registerTool(
    "crear_contacto_prensa",
    {
      title: "Crear contacto de prensa",
      description: "Crea un contacto del módulo de prensa, separado del directorio editorial público.",
      inputSchema: contactSchema.shape,
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult(await press.createContact(input));
    },
  );

  registerTool(
    "actualizar_contacto_prensa",
    {
      title: "Actualizar contacto de prensa",
      description: "Actualiza solo los campos enviados de un contacto de prensa.",
      inputSchema: { id: z.string().uuid(), ...contactSchema.partial().shape },
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...patch }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      if (!Object.keys(patch).length) throw new Error("Enviá al menos un campo para actualizar el contacto");
      const contact = await press.updateContact(id, patch);
      if (!contact) throw new Error("Contacto no encontrado");
      return textResult(contact);
    },
  );

  registerTool(
    "eliminar_contacto_prensa",
    {
      title: "Eliminar contacto de prensa",
      description: "Elimina un contacto solo si no tiene acreditaciones vinculadas.",
      inputSchema: { id: z.string().uuid() },
      outputSchema: pressRemovalOutputSchema,
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult({ id, deleted: await press.remove("contacts", id) });
    },
  );

  registerTool(
    "eliminar_acreditacion",
    {
      title: "Eliminar solicitud de acreditación",
      description: "Elimina una solicitud de acreditación del módulo de prensa.",
      inputSchema: { id: z.string().uuid() },
      outputSchema: pressRemovalOutputSchema,
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult({ id, deleted: await press.remove("accreditations", id) });
    },
  );

  registerTool(
    "crear_cobertura",
    {
      title: "Registrar cobertura",
      description: "Registra una cobertura y valida que el evento vinculado exista.",
      inputSchema: coverageSchema.shape,
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult(await press.createCoverage(input));
    },
  );

  registerTool(
    "actualizar_cobertura",
    {
      title: "Actualizar cobertura",
      description: "Actualiza solo los campos enviados de una cobertura.",
      inputSchema: { id: z.string().uuid(), ...coverageSchema.partial().shape },
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...patch }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      if (!Object.keys(patch).length) throw new Error("Enviá al menos un campo para actualizar la cobertura");
      const coverage = await press.updateCoverage(id, patch);
      if (!coverage) throw new Error("Cobertura no encontrada");
      return textResult(coverage);
    },
  );

  registerTool(
    "eliminar_cobertura",
    {
      title: "Eliminar cobertura",
      description: "Elimina una cobertura registrada.",
      inputSchema: { id: z.string().uuid() },
      outputSchema: pressRemovalOutputSchema,
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult({ id, deleted: await press.remove("coverages", id) });
    },
  );

  registerTool(
    "ejecutar_seguimientos_prensa",
    {
      title: "Ejecutar seguimientos de prensa",
      description:
        "Revisa los seguimientos vencidos. Por defecto simula los envíos; indicá dryRun=false para enviar emails reales.",
      inputSchema: { dryRun: z.boolean().default(true) },
      outputSchema: z.object({ results: z.array(z.unknown()) }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ dryRun }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult({ results: await press.sendDueFollowups(dryRun) });
    },
  );

  registerTool(
    "crear_busqueda_reemplazo",
    {
      title: "Crear búsqueda de reemplazo",
      description: "Publica una búsqueda interna de reemplazo y valida el evento relacionado cuando se informa.",
      inputSchema: replacementSearchSchema.shape,
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult(await press.createReplacementSearch(input));
    },
  );

  registerTool(
    "actualizar_busqueda_reemplazo",
    {
      title: "Actualizar búsqueda de reemplazo",
      description: "Actualiza solo los campos enviados de una búsqueda de reemplazo.",
      inputSchema: { id: z.string().uuid(), ...replacementSearchSchema.partial().shape },
      outputSchema: pressRecordOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...patch }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      if (!Object.keys(patch).length) throw new Error("Enviá al menos un campo para actualizar la búsqueda");
      const search = await press.updateReplacementSearch(id, patch);
      if (!search) throw new Error("Búsqueda de reemplazo no encontrada");
      return textResult(search);
    },
  );

  registerTool(
    "eliminar_busqueda_reemplazo",
    {
      title: "Eliminar búsqueda de reemplazo",
      description: "Elimina una búsqueda solo si no tiene postulaciones vinculadas.",
      inputSchema: { id: z.string().uuid() },
      outputSchema: pressRemovalOutputSchema,
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      return textResult({ id, deleted: await press.remove("replacementSearches", id) });
    },
  );

  registerTool(
    "listar_postulaciones_reemplazo",
    {
      title: "Listar postulaciones de reemplazo",
      description: "Lista las postulaciones recibidas para una búsqueda de reemplazo específica.",
      inputSchema: { searchId: z.string().uuid() },
      outputSchema: z.object({ applications: z.array(z.unknown()) }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["replacements:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ searchId }, extra) => {
      authFromExtra(extra, "replacements:read", readReplacementsRoles);
      return textResult({ applications: await press.listReplacementApplications(searchId) });
    },
  );

  registerTool(
    "asignar_postulacion_reemplazo",
    {
      title: "Asignar postulación de reemplazo",
      description:
        "Asigna la postulación seleccionada y rechaza las demás. Por defecto simula la notificación; para enviar el correo real se requiere Idempotency-Key.",
      inputSchema: {
        id: z.string().uuid(),
        dryRun: z.boolean().default(true),
        idempotencyKey: mailReplyIdempotencyKeySchema.optional(),
      },
      outputSchema: z.object({ applicationId: z.string(), searchId: z.string(), notification: z.unknown() }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, dryRun, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "agenda:write", ["admin", "press"]);
      if (!dryRun && !idempotencyKey) throw new Error("Para enviar la notificación se necesita Idempotency-Key");
      try {
        const result = await press.assignReplacementApplication(
          id,
          dryRun,
          !dryRun && idempotencyKey ? { key: idempotencyKey, actorId: actor.userId } : undefined,
        );
        return textResult(result);
      } catch (error) {
        if (error instanceof IdempotentOperationError) {
          throw new Error(`${error.message} (outcome=${error.reason})`);
        }
        throw error;
      }
    },
  );

  registerTool(
    "obtener_dossier_prensa",
    {
      title: "Consultar dossier de prensa",
      description: "Devuelve la identidad, audiencia y datos de contacto del medio configurados en Afterstage.",
      inputSchema: {},
      outputSchema: mediaKitSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "agenda:read", readAgendaRoles);
      return textResult((await press.snapshot()).mediaKit);
    },
  );

  registerTool(
    "actualizar_dossier_prensa",
    {
      title: "Actualizar dossier de prensa",
      description: "Actualiza solo los campos enviados del dossier. No publica contenido ni envía comunicaciones.",
      inputSchema: mediaKitSchema.partial().shape,
      outputSchema: mediaKitSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["agenda:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      authFromExtra(extra, "agenda:write", ["admin", "press"]);
      if (!Object.keys(input).length) throw new Error("Enviá al menos un campo para actualizar el dossier");
      const mediaKit = await press.updateMediaKit(input);
      return textResult(mediaKit);
    },
  );

  registerTool(
    "buscar_directorio",
    {
      title: "Buscar en directorio",
      description: "Busca artistas, bandas, venues, medios, sellos, agencias y contactos del directorio editorial.",
      inputSchema: {
        query: z.string().max(200).default(""),
        kind: z.enum(directoryKinds).optional(),
        city: z.string().max(120).default(""),
        status: z.enum(directoryStatuses).optional(),
        includeContacts: z.boolean().default(false),
        location: z.object({ lat: z.number(), lng: z.number(), radiusKm: z.number().positive().max(500) }).optional(),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: directoryOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["directory:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, kind, city, status, includeContacts, location, limit }, extra) => {
      const actor = authFromExtra(extra, "directory:read", readDirectoryRoles);
      const items = await directory.list(query, location);
      const candidates = items
        .filter((item) => !kind || item.kind === kind)
        .filter((item) => !city || item.city.toLowerCase().includes(city.trim().toLowerCase()))
        .filter((item) => !status || item.status === status);
      if (includeContacts && !["admin", "editor", "press", "directory"].some((role) => actor.roles.includes(role))) {
        throw new Error("Tu usuario no tiene permiso para consultar datos de contacto");
      }
      const filtered = candidates.slice(0, limit).map((item) => {
        if (includeContacts) return item;
        const { contacts: _contacts, emails: _emails, phones: _phones, ...safeItem } = item;
        return { ...safeItem, contacts: [] };
      });
      return textResult({ items: filtered, total: candidates.length, limit });
    },
  );

  registerTool(
    "crear_contacto",
    {
      title: "Crear entrada de directorio",
      description:
        "Crea una entrada del directorio editorial —banda, artista, medio, sala u organización— con sus contactos y datos de comunicación. Los reintentos idénticos se deduplican; también podés enviar una idempotencyKey estable.",
      inputSchema: { ...directoryInputSchema.shape, idempotencyKey: idempotencyKeySchema.optional() },
      outputSchema: z.object({ id: z.string() }).passthrough(),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["directory:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ idempotencyKey, ...input }, extra) => {
      const actor = authFromExtra(extra, "directory:write", writeDirectoryRoles);
      const directoryInput = directoryInputSchema.parse(input);
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error("No se puede asegurar el reintento de esta operación ahora");
      const requestHash = createHmac("sha256", secret)
        .update(JSON.stringify({ action: "crear_contacto", data: directoryInput }))
        .digest("hex");
      const operationIdentity = idempotencyKey ? `key:${idempotencyKey}` : `payload:${requestHash}`;
      const operationKey = createHash("sha256")
        .update(`mcp-directory-contact:${actor.userId}:${operationIdentity}`)
        .digest("hex");
      const operation = await press.beginIdempotentOperation(operationKey, requestHash);
      if (operation.status === "conflict" || operation.status === "pending")
        throw new IdempotentOperationError(operation.status);
      if (operation.status === "completed") {
        const item = await directory.get((operation.result as { id: string }).id);
        return textResult({ ...item, createdBy: actor.userId, replayed: true });
      }
      const item = await directory.create(directoryInput);
      await press.completeIdempotentOperation(operationKey, { id: item.id });
      return textResult({ ...item, createdBy: actor.userId, replayed: false });
    },
  );

  registerTool(
    "actualizar_contacto",
    {
      title: "Actualizar entrada de directorio",
      description:
        "Actualiza una entrada existente del directorio editorial. Envía solo los campos que cambiaron; no modifica los datos de verificación.",
      inputSchema: { id: z.string().uuid(), ...directoryPatchSchema.shape },
      outputSchema: z.object({ id: z.string() }).passthrough(),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["directory:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...input }, extra) => {
      const actor = authFromExtra(extra, "directory:write", writeDirectoryRoles);
      const item = await directory.update(id, input);
      return textResult({ ...item, updatedBy: actor.userId });
    },
  );

  registerTool(
    "listar_reemplazos",
    {
      title: "Listar reemplazos",
      description: "Consulta búsquedas de reemplazo abiertas, su estado y postulaciones cuando se soliciten.",
      inputSchema: {
        status: z.enum(replacementStatuses).optional(),
        profile: z.enum(replacementProfiles).optional(),
        city: z.string().max(120).default(""),
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        includeApplications: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: replacementsOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["replacements:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ status, profile, city, from, to, includeApplications, limit }, extra) => {
      authFromExtra(extra, "replacements:read", readReplacementsRoles);
      const fromMs = from ? Date.parse(from) : undefined;
      const toMs = to ? Date.parse(to) : undefined;
      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        throw new Error("El inicio del rango no puede ser posterior al final");
      }
      const snapshot = await press.snapshot();
      const candidates = snapshot.replacementSearches
        .filter((item) => !status || item.status === status)
        .filter((item) => !profile || item.profile === profile)
        .filter((item) => !city || item.city.toLowerCase().includes(city.trim().toLowerCase()))
        .filter((item) => {
          const startsAtMs = item.startsAt ? Date.parse(item.startsAt) : undefined;
          if (fromMs !== undefined && (startsAtMs === undefined || startsAtMs < fromMs)) return false;
          if (toMs !== undefined && (startsAtMs === undefined || startsAtMs > toMs)) return false;
          return true;
        })
        .sort((left, right) => (left.startsAt ?? "9999").localeCompare(right.startsAt ?? "9999"));
      const searches = candidates.slice(0, limit);
      return textResult({
        searches,
        ...(includeApplications
          ? {
              applications: snapshot.replacementApplications.filter((item) =>
                searches.some((search) => search.id === item.searchId),
              ),
            }
          : {}),
        total: candidates.length,
        limit,
      });
    },
  );

  const bugReportsUnavailable = (): never => {
    throw new Error("El registro de reportes no está configurado");
  };
  registerTool(
    "crear_reporte_bug",
    {
      title: "Reportar un error o una función faltante",
      description:
        "Envía un reporte a Afterstage asociado únicamente a la cuenta autenticada. No crea issues ni contacta a terceros.",
      inputSchema: {
        type: z.enum(["BUG", "MISSING_FEATURE"]).default("BUG"),
        title: z.string().trim().min(4).max(160),
        description: z.string().trim().min(10).max(4000),
        steps: z.string().trim().max(3000).optional(),
        pageUrl: z.string().trim().max(240).optional(),
      },
      outputSchema: z.object({
        report: z.object({ id: z.string(), status: z.literal("OPEN"), createdAt: z.string() }).passthrough(),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["bug_reports:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      const actor = authFromExtra(extra, "bug_reports:write", [
        "admin",
        "editor",
        "press",
        "directory",
        "community",
        "auditor",
        "social",
      ]);
      if (!bugReports) bugReportsUnavailable();
      const report = await bugReports!.create(bugReportInputSchema.parse(input), actor.userId);
      return textResult({ report });
    },
  );
  registerTool(
    "listar_reportes_bug",
    {
      title: "Ver mis reportes de errores",
      description: "Lista solo los reportes asociados a la cuenta autenticada.",
      inputSchema: {
        status: z.enum(["OPEN", "RESOLVED", "ALL"]).default("OPEN"),
        limit: z.number().int().min(1).max(50).default(20),
      },
      outputSchema: z.object({ reports: z.array(z.unknown()) }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["bug_reports:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ status, limit }, extra) => {
      const actor = authFromExtra(extra, "bug_reports:read", [
        "admin",
        "editor",
        "press",
        "directory",
        "community",
        "auditor",
        "social",
      ]);
      if (!bugReports) bugReportsUnavailable();
      return textResult({ reports: await bugReports!.list(actor.userId, status, limit) });
    },
  );

  registerTool(
    "listar_reportes_bug_admin",
    {
      title: "Revisar reportes de errores (admin)",
      description: "Lista reportes enviados por los usuarios para triage. Solo disponible para administradores.",
      inputSchema: {
        status: z.enum(["OPEN", "RESOLVED", "ALL"]).default("OPEN"),
        limit: z.number().int().min(1).max(50).default(20),
      },
      outputSchema: z.object({ reports: z.array(z.unknown()) }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["bug_reports:admin"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ status, limit }, extra) => {
      authFromExtra(extra, "bug_reports:admin", ["admin"]);
      if (!bugReports) bugReportsUnavailable();
      return textResult({ reports: await bugReports!.listAll(status, limit) });
    },
  );

  registerTool(
    "resolver_reporte_bug",
    {
      title: "Marcar un reporte como resuelto (admin)",
      description: "Cierra un reporte interno de Afterstage. No envía comunicaciones externas.",
      inputSchema: { reportId: z.string().uuid() },
      outputSchema: z.object({ report: z.unknown().nullable() }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["bug_reports:admin"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ reportId }, extra) => {
      authFromExtra(extra, "bug_reports:admin", ["admin"]);
      if (!bugReports) bugReportsUnavailable();
      return textResult({ report: (await bugReports!.resolve(reportId)) ?? null });
    },
  );

  registerTool(
    "crear_nota",
    {
      title: "Guardar nota redactada por el agente",
      description:
        "Guarda como borrador una nota que el agente ya redactó. El MCP no llama a otra IA, nunca publica ni programa automáticamente y no envía comunicaciones.",
      inputSchema: {
        title: z.string().trim().min(1).max(180),
        summary: z.string().max(600).default(""),
        body: z.string().trim().min(1).max(50_000),
        instagramCopy: z.string().max(2_200).default(""),
        facebookCopy: z.string().default(""),
        channels: z.array(z.enum(channels)).default(["website", "instagram"]),
        tags: z.array(z.string().max(80)).default([]),
        source: z.string().max(500).default(""),
        images: z
          .array(imageInputSchema)
          .max(10)
          .default([])
          .describe("Imágenes para guardar junto con la nota. Enviá cada archivo como base64 o data URL."),
        idempotencyKey: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Clave estable para repetir la misma solicitud sin crear otro borrador"),
      },
      outputSchema: z
        .object({
          id: z.string(),
          status: z.literal("draft"),
          createdBy: z.string(),
        })
        .passthrough(),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const note = await manager.createAgentNote(input, actor.userId);
      return textResult({ ...publicNote(note), createdBy: actor.userId });
    },
  );

  registerTool(
    "programar_extra_editorial_instagram",
    {
      title: "Programar publicación extra editorial en Instagram",
      description:
        "Programa una pieza distinta adicional al feed diario. No publica de inmediato ni pide confirmación manual adicional. La pieza debe estar aprobada, tener foto real verificable y mantenerse dentro del máximo diario y espaciado configurables.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        scheduledAt: z.string().datetime(),
        editorialReason: z.string().trim().min(10).max(500),
      },
      outputSchema: noteOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["instagram:publish"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, scheduledAt, editorialReason }, extra) => {
      const actor = authFromExtra(extra, "instagram:publish", ["admin", "editor", "social"]);
      const note = await manager.scheduleInstagramEditorialExtra(id, scheduledAt, editorialReason);
      log("info", "instagram_editorial_extra_scheduled", { contentId: id, actorId: actor.userId });
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "publicar_nota_instagram",
    {
      title: "Publicar ahora en Instagram por decisión del administrador",
      description:
        "Publica una única nota aprobada o fallida destinada solo a Instagram. Usá esta acción únicamente si un administrador ordenó publicar esa pieza específica. La información de procedencia y crédito queda en la ficha, pero la revisión de derechos no bloquea el envío. No habilita reintentos automáticos. Para un extra autorizado, incluí confirmExtraPublication y extraReason.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        confirmManualPublication: z.literal(true),
        confirmExtraPublication: z.literal(true).optional(),
        extraReason: z.string().trim().min(10).max(500).optional(),
      },
      outputSchema: noteOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["instagram:publish"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, confirmExtraPublication, extraReason }, extra) => {
      if (Boolean(confirmExtraPublication) !== Boolean(extraReason))
        throw new Error("Un extra requiere confirmación explícita y motivo");
      const actor = authFromExtra(extra, "instagram:publish", ["admin"]);
      log("info", "instagram_manual_publish", { contentId: id, actorId: actor.userId, assetReviewUnchanged: true });
      const note = await manager.publishInstagramOnAdminDecision(id, extraReason);
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "recompartir_nota_instagram",
    {
      title: "Recompartir nota en Instagram",
      description:
        "Publica en Instagram una nueva versión de una nota ya publicada. Requiere instagram:publish y una clave estable para impedir publicaciones duplicadas al reintentar.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        idempotencyKey: idempotencyKeySchema,
      },
      outputSchema: noteOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["instagram:publish"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "instagram:publish", ["admin", "editor", "social"]);
      if (
        !actor.roles.includes("admin") &&
        !actor.roles.includes("social") &&
        !actor.permissions.includes("instagram:publish")
      )
        throw new Error("Se requiere el permiso instagram:publish");
      const note = await manager.repostInstagram(id, false, { key: idempotencyKey, actorId: actor.userId });
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "agregar_imagenes_nota",
    {
      title: "Agregar imágenes a una nota",
      description:
        "Adjunta una o más imágenes en base64 a una nota existente. Las imágenes se guardan en el almacenamiento de medios de Afterstage y se agregan al borrador sin publicar automáticamente.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        images: z.array(imageInputSchema).min(1).max(10),
      },
      outputSchema: noteMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, images }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const note = await manager.addImages(id, images);
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "eliminar_publicacion_instagram",
    {
      title: "Eliminar publicación de Instagram",
      description:
        "Elimina el medio parent de Instagram asociado a una nota publicada. Requiere el acceso instagram:delete autorizado por el rol admin actual o asignado explícitamente al usuario. Conserva la nota, métricas e historial y solo registra la retirada tras confirmación de Meta o ausencia confirmada.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        reason: z.string().trim().min(5).max(500),
      },
      outputSchema: z.object({
        status: z.enum(["removed", "already_removed", "unsupported_connection"]),
        note: noteOutputSchema,
        reason: z.string().optional(),
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["instagram:delete"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, reason }, extra) => {
      const actor = authFromExtra(extra, "instagram:delete");
      if (!actor.roles.includes("admin") && !actor.permissions.includes("instagram:delete"))
        throw new Error("Se requiere el acceso instagram:delete");
      const result = await manager.removeInstagramPublication(id, actor.userId, reason);
      log("info", "instagram_publication_removal", {
        contentId: id,
        actorId: actor.userId,
        status: result.status,
        mediaId: result.note.remoteIds.instagram,
      });
      return textResult({
        status: result.status,
        note: publicNote(result.note),
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  );

  registerTool(
    "registrar_retiro_manual_instagram",
    {
      title: "Registrar retirada manual de Instagram",
      description:
        "Registra que el titular informó haber retirado una publicación. No llama a Meta ni cambia el estado remoto. El registro bloquea la republicación desde esta nota y puede verificarse con la herramienta separada.",
      inputSchema: { id: z.string().trim().min(1).max(180), reason: z.string().trim().min(5).max(500) },
      outputSchema: noteOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["instagram:delete"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, reason }, extra) => {
      const actor = authFromExtra(extra, "instagram:delete");
      if (!actor.roles.includes("admin") && !actor.permissions.includes("instagram:delete"))
        throw new Error("Se requiere el acceso instagram:delete");
      const note = await manager.recordOwnerReportedInstagramRemoval(id, actor.userId, reason);
      log("info", "instagram_manual_removal_reported", {
        contentId: id,
        actorId: actor.userId,
        mediaId: note.remoteIds.instagram,
      });
      return textResult(publicNote(note));
    },
  );

  registerTool(
    "verificar_retiro_instagram",
    {
      title: "Verificar retirada de Instagram",
      description:
        "Consulta el media ID exacto ante Meta usando la autorización consentida de Facebook Login. No envía DELETE. Si Meta no permite distinguir ausencia de falta de permisos, conserva el estado como no verificado.",
      inputSchema: { id: z.string().trim().min(1).max(180) },
      outputSchema: z.object({
        status: z.enum(["verified_present", "verified_absent", "unverified"]),
        note: noteOutputSchema,
        permalink: z.string().url().optional(),
        reason: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["instagram:delete"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      const actor = authFromExtra(extra, "instagram:delete");
      if (!actor.roles.includes("admin") && !actor.permissions.includes("instagram:delete"))
        throw new Error("Se requiere el acceso instagram:delete");
      const result = await manager.verifyOwnerReportedInstagramRemoval(id);
      log("info", "instagram_removal_verification", {
        contentId: id,
        actorId: actor.userId,
        status: result.status,
        mediaId: result.note.instagramRemoval?.mediaId,
      });
      return textResult({
        status: result.status,
        note: publicNote(result.note),
        ...(result.permalink ? { permalink: result.permalink } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  );

  registerTool(
    "crear_carrusel_instagram",
    {
      title: "Crear carrusel de Instagram",
      description:
        "Antes de redactar, consultá listar_plantillas_sociales y seguí sus reglas editoriales y la estructura de la plantilla elegida. No inventes datos; si faltan hechos esenciales, pedí fuentes o excluilos. Recibe fotos, texto por lámina, caption, fuente y créditos; renderiza y guarda un borrador con URLs para revisión. Nunca publica automáticamente. Reutilizá la misma idempotencyKey si reintentás la misma solicitud.",
      inputSchema: { ...instagramCarouselInputSchema.shape, idempotencyKey: idempotencyKeySchema },
      outputSchema: carouselOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ idempotencyKey, ...input }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const template = await templates.get(input.templateId);
      if (!template) throw new Error("No se encontró la plantilla seleccionada");
      const operation = await runMcpIdempotentOperation(
        press,
        actor.userId,
        "crear_carrusel_instagram",
        idempotencyKey,
        input,
        async () => {
          const created = await manager.createInstagramCarousel(input, actor.userId, template);
          if (input.seriesId && socialSeries) await socialSeries.completeDraftRun(input.seriesId, created.id);
          return { id: created.id };
        },
      );
      const note = publicCarousel(await manager.required(operation.id), actor.userId);
      return textResult(note);
    },
  );

  registerTool(
    "buscar_fotos_instagram",
    {
      title: "Buscar fotos reales para Instagram",
      description:
        "Busca candidatos en Openverse con licencia declarada compatible con uso comercial y modificaciones. Los resultados no tienen derechos verificados y nunca autorizan el uso por sí mismos. Revisá tema, fecha/contexto, licencia y evidencia de forma independiente; si no hay candidato adecuado, usá una gráfica tipográfica de Afterstage.",
      inputSchema: { query: z.string().trim().min(3).max(200), limit: z.number().int().min(1).max(20).default(10) },
      outputSchema: z.object({
        provider: z.literal("Openverse"),
        rightsVerified: z.literal(false),
        candidates: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            imageUrl: z.string().url(),
            sourceUrl: z.string().url(),
            creator: z.string(),
            creatorUrl: z.string().url().nullable(),
            license: z.string(),
            licenseVersion: z.string(),
            licenseUrl: z.string().url().nullable(),
            providerName: z.string(),
            sourceName: z.string(),
            thumbnailUrl: z.string().url().nullable(),
            width: z.number().nullable(),
            height: z.number().nullable(),
            tags: z.array(z.string()),
            rightsVerified: z.literal(false),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ query, limit }, extra) => {
      const actor = authFromExtra(extra, "notes:read", readNotesRoles);
      const candidates = await manager.searchPhotoCandidates(query, limit);
      log("info", "instagram_photo_candidates_searched", {
        correlationId,
        actorId: actor.userId,
        query,
        resultCount: candidates.length,
      });
      return textResult({ provider: "Openverse", rightsVerified: false, candidates });
    },
  );

  registerTool(
    "crear_grafica_tipografica_instagram",
    {
      title: "Crear una placa editorial tipográfica",
      description:
        "Usá este flujo cuando no haya una foto real pertinente con derechos verificables. Renderiza una placa de marca desde una plantilla y solo copy/datos provistos; no recibe ni genera imágenes. Guarda un borrador para revisión y nunca publica automáticamente.",
      inputSchema: instagramEditorialGraphicInputSchema.shape,
      outputSchema: carouselOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ idempotencyKey, slides, templateId, ...copy }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const template = await templates.get(templateId);
      if (!template) throw new Error("No se encontró la plantilla seleccionada");
      const operation = await runMcpIdempotentOperation(
        press,
        actor.userId,
        "crear_grafica_tipografica_instagram",
        idempotencyKey,
        { templateId, slides, ...copy },
        async () => {
          const created = await manager.prepareEditorialGraphic(
            template,
            { ...copy, idempotencyKey: `instagram-brand-graphic:${actor.userId}:${idempotencyKey}` },
            slides,
          );
          return { id: created.id };
        },
      );
      return textResult(publicCarousel(await manager.required(operation.id), actor.userId));
    },
  );

  registerTool(
    "revisar_derechos_foto_instagram",
    {
      title: "Revisar derechos y relevancia de foto",
      description:
        "Registra la revisión humana de una foto del borrador. Aprobar exige confirmar que es una fotografía real (no sintética), comprobar los términos de la licencia o permiso, confirmar pertinencia temática/temporal, comprobar trazabilidad completa, usos compatibles con Instagram/edición/comercial/Meta y dejar nota concreta. Una foto de archivo no debe presentarse como imagen del evento actual. No publica ni aprueba el contenido.",
      inputSchema: {
        publicationId: z.string().trim().min(1).max(180),
        slide: z.number().int().min(1).max(9),
        decision: z.enum(["approved", "rejected"]),
        relevanceNotes: z.string().trim().min(1).max(1000),
        isAuthenticPhotoVerified: z.boolean().default(false),
        contextVerified: z.boolean().default(false),
        isLicenseVerified: z
          .boolean()
          .default(false)
          .describe(
            "Confirma que una persona revisó los términos y verificó los usos de Instagram, adaptación, comercio y sublicencia técnica requeridos",
          ),
      },
      outputSchema: z.object({
        publicationId: z.string(),
        slide: z.number(),
        decision: z.enum(["approved", "rejected"]),
        draftStatus: z.string(),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (
      { publicationId, slide, decision, relevanceNotes, isAuthenticPhotoVerified, contextVerified, isLicenseVerified },
      extra,
    ) => {
      const actor = authFromExtra(extra, "notes:write", ["admin", "editor"]);
      const updated = await manager.reviewInstagramPhoto(
        publicationId,
        slide,
        actor.userId,
        decision,
        relevanceNotes,
        isAuthenticPhotoVerified,
        contextVerified,
        isLicenseVerified,
      );
      log("info", "instagram_photo_rights_reviewed", {
        correlationId,
        publicationId,
        slide,
        reviewerId: actor.userId,
        decision,
      });
      return textResult({ publicationId, slide, decision, draftStatus: updated.status });
    },
  );

  const standardsOutputSchema = z.object({
    standards: socialEditorialStandardsSchema,
    revision: z.number().int().nonnegative(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
  });

  registerTool(
    "obtener_estandares_publicaciones",
    {
      title: "Obtener estándares de publicaciones",
      description: "Consulta los estándares editoriales generales y su revisión actual.",
      inputSchema: {},
      outputSchema: standardsOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      if (!socialTemplates) throw new Error("Los estándares no están configurados");
      return textResult(await socialTemplates.getEditorialStandards());
    },
  );

  registerTool(
    "actualizar_estandares_publicaciones",
    {
      title: "Actualizar estándares de publicaciones",
      description:
        "Reemplaza los estándares editoriales generales. Consultá la revisión actual antes de editar y enviá todas las secciones.",
      inputSchema: {
        standards: socialEditorialStandardsSchema,
        expectedRevision: z.number().int().nonnegative().optional(),
      },
      outputSchema: standardsOutputSchema,
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ standards, expectedRevision }, extra) => {
      const actor = authFromExtra(extra, "notes:write", ["admin", "editor"]);
      if (!socialTemplates) throw new Error("Los estándares no están configurados");
      return textResult(await socialTemplates.updateEditorialStandards(standards, actor.userId, expectedRevision));
    },
  );

  registerTool(
    "listar_plantillas_sociales",
    {
      title: "Listar plantillas sociales",
      description:
        "Primer paso obligatorio antes de crear una publicación. Devuelve estilos visuales (composición, paleta y formato) por separado de las guías editoriales (temas, propósito, hechos a verificar y estructura narrativa). Elegí un estilo por su visualStyleId y combiná la guía editorial adecuada al tema. No confundas tema con diseño ni inventes datos faltantes.",
      inputSchema: {},
      outputSchema: socialTemplatesOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      if (!socialTemplates) throw new Error("Las plantillas sociales no están configuradas");
      const catalog = await socialTemplates.list({ status: "published", channel: "instagram" });
      const styleRecords = new Map<string, (typeof catalog)[number]>();
      for (const template of catalog) {
        const key = `${template.outputType}:${template.visualStyle.id}`;
        if (!styleRecords.has(key)) styleRecords.set(key, template);
      }
      const templates = [...styleRecords.values()].map((template) => ({
        id: template.id,
        visualStyleId: template.visualStyle.id,
        outputType: template.outputType,
        name: template.visualStyle.name,
        description: template.visualStyle.description,
        canvas: template.canvas,
        visualStyle: template.visualStyle,
      }));
      const editorialGuides = catalog.map((template) => ({
        templateId: template.id,
        slug: template.slug,
        name: template.name,
        description: template.description,
        editorialSection: template.editorialSection,
        outputType: template.outputType,
        channels: template.channels,
        templateVersion: template.templateVersion,
        guidanceVersion: template.guidanceVersion,
        fields: template.fields,
        slides: template.slides,
        editorialGuidance: template.editorialGuidance,
      }));
      return textResult({
        editorialStandards: (await socialTemplates.getEditorialStandards()).standards,
        templates,
        editorialGuides,
        totalStyles: templates.length,
        totalGuides: editorialGuides.length,
      });
    },
  );

  registerTool(
    "crear_pieza_instagram",
    {
      title: "Crear post o historias de Instagram",
      description:
        "Crea como borrador un post 4:5 o una historia 9:16 a partir de una plantilla visual. Incluí una foto y el texto integrado; Afterstage compone la imagen y devuelve su URL para que puedas revisarla. Nunca publica automáticamente. Reutilizá la misma idempotencyKey si reintentás la misma solicitud.",
      inputSchema: { ...instagramSocialPublicationInputShape, idempotencyKey: idempotencyKeySchema },
      outputSchema: carouselOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ idempotencyKey, ...input }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const template = await templates.get(input.templateId);
      if (!template) throw new Error("No se encontró la plantilla seleccionada");
      const operation = await runMcpIdempotentOperation(
        press,
        actor.userId,
        "crear_pieza_instagram",
        idempotencyKey,
        input,
        async () => {
          const created = await manager.createInstagramSocialPublication(input, actor.userId, template);
          if (input.seriesId && socialSeries) await socialSeries.completeDraftRun(input.seriesId, created.id);
          return { id: created.id };
        },
      );
      const note = publicCarousel(await manager.required(operation.id), actor.userId);
      return textResult(note);
    },
  );

  registerTool(
    "listar_series_sociales",
    {
      title: "Listar series de publicaciones",
      description:
        "Muestra las series de Afterstage. Las series editoriales producen borradores para revisar; las secuencias fijas configuradas para publicación automática publican sus medios en el horario indicado.",
      inputSchema: {},
      outputSchema: socialSeriesOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "notes:read", readNotesRoles);
      if (!socialSeries || !socialTemplates) throw new Error("La gestión de series sociales no está configurada");
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
      const series = await Promise.all(
        (await socialSeries.list()).map(async (item) => {
          const template = await socialTemplates.findBySlug(item.templateSlug);
          return {
            ...item,
            templateName: template?.name ?? "Formato no disponible",
            outputType: template?.outputType ?? "unknown",
            due: Boolean(item.active && item.nextRunAt && item.nextRunAt <= today),
          };
        }),
      );
      return textResult({ series, total: series.length });
    },
  );

  registerTool(
    "crear_serie_social",
    {
      title: "Crear una serie recurrente",
      description:
        "Guarda una serie editorial, que genera borradores manualmente, o una secuencia de tres Stories con publicación automática. Repetir el mismo slug y contenido devuelve la serie existente; otro contenido con el mismo slug se rechaza. La secuencia automática requiere frecuencia diaria, permiso instagram:publish y una cuenta de Instagram Business conectada.",
      inputSchema: socialSeriesInputShape,
      outputSchema: socialSeriesMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!socialSeries || !socialTemplates) throw new Error("La gestión de series sociales no está configurada");
      const parsed = socialSeriesSchema.parse(input);
      if (
        parsed.autoPublish &&
        parsed.active &&
        !(
          actor.roles.some((role) => role === "admin" || role === "social") ||
          actor.permissions.includes("instagram:publish")
        )
      ) {
        throw new Error("Se requiere el permiso instagram:publish para activar la publicación automática");
      }
      const template = await socialTemplates.findBySlug(parsed.templateSlug);
      if (!template || template.status !== "published") throw new Error("El formato social no está disponible");
      const series = await socialSeries.create(parsed);
      return textResult({ series });
    },
  );

  registerTool(
    "actualizar_serie_social",
    {
      title: "Actualizar una serie recurrente",
      description:
        "Cambia la frecuencia, el estado o la pauta editorial de una serie. En una secuencia automática, desactivar la serie la pausa; pausar no elimina publicaciones programadas ni anteriores.",
      inputSchema: socialSeriesInputShape,
      outputSchema: socialSeriesMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!socialSeries || !socialTemplates) throw new Error("La gestión de series sociales no está configurada");
      const parsed = socialSeriesSchema.parse(input);
      if (!parsed.id) throw new Error("Indicá el id de la serie a actualizar");
      if (
        parsed.autoPublish &&
        parsed.active &&
        !(
          actor.roles.some((role) => role === "admin" || role === "social") ||
          actor.permissions.includes("instagram:publish")
        )
      ) {
        throw new Error("Se requiere el permiso instagram:publish para activar la publicación automática");
      }
      const template = await socialTemplates.findBySlug(parsed.templateSlug);
      if (!template || template.status !== "published") throw new Error("El formato social no está disponible");
      const series = await socialSeries.save(parsed, parsed.id);
      return textResult({ series });
    },
  );

  registerTool(
    "crear_borrador_serie_social",
    {
      title: "Crear borrador desde una serie",
      description:
        "Genera un post, historia o carrusel con el formato asociado a una serie y actualiza su próxima fecha. Adjuntá las imágenes y datos verificados del ciclo; el resultado siempre queda en borrador y no se publica.",
      inputSchema: {
        seriesId: z.string().trim().min(2).max(120),
        title: z.string().trim().min(1).max(180),
        instagramCopy: z.string().trim().min(1).max(2200),
        slides: z
          .array(z.object({ image: imageInputSchema, text: z.string().trim().min(1).max(180) }))
          .min(1)
          .max(9),
        tags: z.array(z.string().trim().min(1).max(80)).max(30).default([]),
        source: z.string().trim().min(1).max(500),
        author: z.string().trim().max(180).default(""),
        photographer: z.string().trim().max(180).default(""),
        idempotencyKey: idempotencyKeySchema,
      },
      outputSchema: seriesDraftOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ idempotencyKey, ...input }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!socialSeries || !socialTemplates) throw new Error("La gestión de series sociales no está configurada");
      const series = await socialSeries.get(input.seriesId);
      if (!series?.active) throw new Error("La serie está pausada o no existe");
      if (series.autoPublish)
        throw new Error("Esta secuencia se publica automáticamente y no admite borradores manuales");
      const template = await socialTemplates.findBySlug(series.templateSlug);
      if (!template || template.status !== "published") throw new Error("El formato de la serie no está disponible");
      if (template.outputType === "carousel" && input.slides.length < 2)
        throw new Error("El carrusel necesita al menos dos láminas");
      if (template.outputType !== "carousel" && input.slides.length !== 1)
        throw new Error("Este formato usa una sola lámina");
      const content = { ...input, templateId: template.id };
      const operation = await runMcpIdempotentOperation(
        press,
        actor.userId,
        "crear_borrador_serie_social",
        idempotencyKey,
        input,
        async () => {
          const draft =
            template.outputType === "carousel"
              ? await manager.createInstagramCarousel(content, actor.userId, template)
              : await manager.createInstagramSocialPublication(
                  { ...content, type: template.outputType },
                  actor.userId,
                  template,
                );
          const updatedSeries = await socialSeries.completeDraftRun(series.id, draft.id);
          return { id: draft.id, seriesNextRunAt: updatedSeries.nextRunAt };
        },
      );
      const draft = publicCarousel(await manager.required(operation.id), actor.userId);
      return textResult({ ...draft, seriesNextRunAt: operation.seriesNextRunAt });
    },
  );

  registerTool(
    "corregir_lamina_instagram",
    {
      title: "Reemplazar imagen de una pieza de Instagram",
      description:
        "Recibe la imagen corregida y reemplaza la lámina indicada de un borrador de carrusel, post o historia. Devuelve las URLs actuales para volver a revisarlas.",
      inputSchema: {
        publicationId: z.string().trim().min(1).max(180),
        slide: z.number().int().positive(),
        image: correctedCarouselImageSchema.shape.image,
      },
      outputSchema: carouselOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ publicationId, slide, image }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!socialTemplates) throw new Error("Las plantillas sociales no están configuradas");
      const current = await manager.required(publicationId);
      if (!current.socialTemplateId) throw new Error("El borrador no tiene una plantilla social asociada");
      const template = await socialTemplates.get(current.socialTemplateId);
      if (!template) throw new Error("No se encontró la plantilla del borrador");
      const updated = await manager.replaceInstagramCarouselImage(publicationId, slide, { image }, template);
      return textResult(publicCarousel(updated, actor.userId));
    },
  );

  registerTool(
    "seleccionar_ordenar_medios_instagram",
    {
      title: "Seleccionar y ordenar imágenes de Instagram",
      description:
        "Reordena o quita imágenes ya adjuntas a un borrador de Instagram y actualiza la vista previa sin crear otra nota ni subir medios. En un carrusel conservá de dos a nueve láminas; un post o historia debe conservar una sola. No cambia créditos, procedencia, derechos ni estado editorial, y no publica ni programa.",
      inputSchema: {
        publicationId: z.string().trim().min(1).max(180),
        assetIds: z.array(z.string().trim().min(1).max(180)).min(1).max(9),
      },
      outputSchema: carouselOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ publicationId, assetIds }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const updated = await manager.selectInstagramPublicationMedia(publicationId, assetIds);
      return textResult(publicCarousel(updated, actor.userId));
    },
  );

  registerTool(
    "modificar_nota",
    {
      title: "Modificar nota",
      description:
        "Actualiza el contenido editorial de una nota existente. Requiere el ID de la nota y solo modifica los campos enviados; no publica ni cambia estados internos del flujo.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        ...noteUpdateFields,
      },
      outputSchema: noteMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...patch }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!Object.keys(patch).length) throw new Error("Enviá al menos un campo para modificar la nota");
      const note = await manager.update(id, patch);
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "actualizar_nota",
    {
      title: "Actualizar nota",
      description:
        "Nombre canónico para actualizar una nota existente. Modifica solo los campos enviados; no publica ni cambia estados internos del flujo.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        ...noteUpdateFields,
      },
      outputSchema: noteMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, ...patch }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      if (!Object.keys(patch).length) throw new Error("Enviá al menos un campo para actualizar la nota");
      const note = await manager.update(id, patch);
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "recuperar_fallo_publicacion",
    {
      title: "Recuperar fallo de publicación de Story",
      description:
        "Recupera únicamente la falla histórica exacta de una Story renderizada que llegó a Meta sin la única imagen pública. Exige la revisión esperada, una razón y clave idempotente; rechaza cualquier container/ID remoto o resultado incierto. Solo devuelve la nota a draft y reinicia intentos/error para que vuelva a revisión y programación normal. No aprueba, programa ni publica.",
      inputSchema: {
        id: z.string().uuid(),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        reason: z.string().trim().min(10).max(500),
        idempotencyKey: z
          .string()
          .trim()
          .min(8)
          .max(128)
          .regex(/^[A-Za-z0-9._:-]+$/),
      },
      outputSchema: z.object({
        id: z.string().uuid(),
        status: z.literal("draft"),
        attempts: z.literal(0),
        lastError: z.null(),
        recoveredAt: z.string().datetime(),
        reason: z.string(),
        recoveryCode: z.literal("legacy_rendered_story_media_filter"),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, expectedRevision, reason, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const recoveryCode = "legacy_rendered_story_media_filter" as const;
      const result = await runMcpIdempotentOperation(
        press,
        actor.userId,
        "recuperar_fallo_publicacion",
        idempotencyKey,
        { id, expectedRevision, reason: reason.trim() },
        async () => {
          const note = await manager.recoverLegacyRenderedStoryPublicationFailure(id, expectedRevision);
          return {
            id: note.id,
            status: "draft" as const,
            attempts: 0 as const,
            lastError: null,
            recoveredAt: note.updatedAt,
            reason: reason.trim(),
            recoveryCode,
          };
        },
      );
      return textResult(result);
    },
  );

  registerTool(
    "cambiar_estado_nota",
    {
      title: "Cambiar estado de nota",
      description: "Avanza una nota por el flujo editorial validando las transiciones permitidas.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        status: z.enum(["idea", "draft", "review", "approved", "scheduled"]),
      },
      outputSchema: noteMutationOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notes:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, status }, extra) => {
      const actor = authFromExtra(extra, "notes:write", writeNotesRoles);
      const note = await manager.update(id, { status });
      return textResult({ ...publicNote(note), updatedBy: actor.userId });
    },
  );

  registerTool(
    "listar_rutas_correo",
    {
      title: "Listar rutas de correo",
      description:
        "Consulta las direcciones de Afterstage y sus destinatarios de reenvío. Una ruta sin destinatarios solo archiva los mensajes en la bandeja de Afterstage.",
      inputSchema: {},
      outputSchema: mailRoutesOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "mail:read", readMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      return textResult({ routes: await mailboxManager.listRoutes() });
    },
  );

  registerTool(
    "listar_blacklist_correo",
    {
      title: "Listar remitentes bloqueados",
      description:
        "Consulta la blacklist de correo de Afterstage. Una lista vacía permite que la aplicación procese cualquier remitente que Cloudflare haya aceptado.",
      inputSchema: {},
      outputSchema: mailBlacklistOutputSchema,
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (_input, extra) => {
      authFromExtra(extra, "mail:read", readMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      return textResult({ entries: await mailboxManager.listBlockedSenders() });
    },
  );

  registerTool(
    "actualizar_blacklist_correo",
    {
      title: "Actualizar blacklist de correo",
      description:
        "Reemplaza la blacklist de Afterstage. Acepta emails exactos o dominios con @ (por ejemplo, @ejemplo.com); enviá [] para mantenerla vacía.",
      inputSchema: { entries: z.array(z.string()).max(200) },
      outputSchema: mailBlacklistOutputSchema,
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ entries }, extra) => {
      authFromExtra(extra, "mail:write", writeMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      return textResult({ entries: await mailboxManager.setBlockedSenders(blockedSendersSchema.parse(entries)) });
    },
  );

  registerTool(
    "listar_conversaciones_correo",
    {
      title: "Listar conversaciones de correo",
      description:
        "Lista los mensajes recibidos y enviados en las bandejas de Afterstage, con asunto, participantes, vista previa y dirección de archivo opcional.",
      inputSchema: {
        mailbox: z.string().trim().email().optional(),
        limit: z.number().int().min(1).max(100).default(50),
      },
      outputSchema: z.object({ conversations: z.array(mailThreadSummaryOutputSchema) }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ mailbox, limit }, extra) => {
      authFromExtra(extra, "mail:read", readMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      const conversations = (await mailboxManager.listThreads())
        .filter((thread) => !mailbox || thread.mailbox?.toLowerCase() === mailbox.toLowerCase())
        .slice(0, limit);
      return textResult({ conversations });
    },
  );

  registerTool(
    "leer_conversacion_correo",
    {
      title: "Leer conversación de correo",
      description:
        "Lee el contenido completo de una conversación, incluidos los cuerpos de texto y HTML de cada mensaje.",
      inputSchema: { id: z.string().trim().min(1).max(180) },
      outputSchema: z.object({ conversation: mailThreadOutputSchema }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id }, extra) => {
      authFromExtra(extra, "mail:read", readMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      const conversation = await mailboxManager.readThread(id);
      if (!conversation) throw new Error("Conversación no encontrada");
      return textResult({ conversation });
    },
  );

  registerTool(
    "responder_conversacion_correo",
    {
      title: "Responder una conversación de correo",
      description:
        "Envía una respuesta a una conversación de Afterstage. Reutilizá la misma idempotencyKey si repetís exactamente la misma solicitud; una clave con otro contenido se rechaza.",
      inputSchema: {
        id: z.string().trim().min(1).max(180),
        ...mailReplySchema.shape,
        idempotencyKey: mailReplyIdempotencyKeySchema,
      },
      outputSchema: z.object({ message: mailMessageOutputSchema }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:reply"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ id, text, html, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "mail:reply", replyMailRoles);
      if (!mailboxManager) throw new Error("La gestión del correo no está configurada");
      try {
        const message = await mailboxManager.reply(
          id,
          { text, ...(html !== undefined ? { html } : {}) },
          { key: idempotencyKey, actorId: actor.userId },
        );
        return textResult({ message });
      } catch (error) {
        if (error instanceof IdempotentOperationError) {
          return {
            content: [{ type: "text" as const, text: error.message }],
            isError: true,
            structuredContent: { error: error.message, outcome: error.reason },
          };
        }
        throw error;
      }
    },
  );

  registerTool(
    "crear_ruta_correo",
    {
      title: "Crear ruta de correo",
      description:
        "Crea una dirección grupal de Afterstage. Dejá destinations vacío para guardar los mensajes solo en la bandeja interna, sin reenviarlos.",
      inputSchema: {
        address: z.string().trim().email().max(180),
        label: z.string().trim().min(1).max(80),
        kind: z.enum(["personal", "distribution"]).default("distribution"),
        destinations: z.array(z.string().trim().email().max(180)).max(50).default([]),
      },
      outputSchema: z.object({ route: mailRouteOutputSchema }),
      annotations: { destructiveHint: false, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async (input, extra) => {
      authFromExtra(extra, "mail:write", writeMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      return textResult({ route: await mailboxManager.createRoute(mailRouteInputSchema.parse(input)) });
    },
  );

  registerTool(
    "actualizar_ruta_correo",
    {
      title: "Actualizar ruta de correo",
      description:
        "Actualiza una ruta existente. Enviá destinations como [] para dejarla en modo archivo interno sin reenvíos.",
      inputSchema: {
        address: z.string().trim().email().max(180),
        label: z.string().trim().min(1).max(80).optional(),
        kind: z.enum(["personal", "distribution"]).optional(),
        destinations: z.array(z.string().trim().email().max(180)).max(50).optional(),
      },
      outputSchema: z.object({ route: mailRouteOutputSchema }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ address, ...patch }, extra) => {
      authFromExtra(extra, "mail:write", writeMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      const parsed = mailRoutePatchSchema.parse(patch);
      if (!Object.keys(parsed).length) throw new Error("Enviá al menos un campo para actualizar la ruta");
      const route = await mailboxManager.updateRoute(address, parsed);
      if (!route) throw new Error("Ruta de correo no encontrada");
      return textResult({ route });
    },
  );

  registerTool(
    "eliminar_ruta_correo",
    {
      title: "Eliminar ruta de correo",
      description:
        "Elimina una dirección grupal. Los mensajes futuros enviados a esa dirección dejarán de procesarse por esa ruta.",
      inputSchema: { address: z.string().trim().email().max(180) },
      outputSchema: z.object({ address: z.string(), deleted: z.literal(true) }),
      annotations: { destructiveHint: true, idempotentHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["mail:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ address }, extra) => {
      authFromExtra(extra, "mail:write", writeMailRoles);
      if (!mailboxManager) throw new Error("La bandeja de correo no está disponible");
      if (!(await mailboxManager.deleteRoute(address))) throw new Error("Ruta de correo no encontrada");
      return textResult({ address: address.trim().toLowerCase(), deleted: true });
    },
  );

  registerTool(
    "obtener_estado_plataforma",
    {
      title: "Consultar operaciones de plataforma",
      description:
        "Devuelve el estado de perfiles, búsquedas, postulaciones, traslados, seguros, conversaciones y catálogo. Los datos personales se omiten salvo que includePersonalData sea true y la cuenta tenga rol admin.",
      inputSchema: { includePersonalData: z.boolean().default(false) },
      outputSchema: z.object({ snapshot: z.unknown() }),
      annotations: { readOnlyHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["platform:read"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ includePersonalData }, extra) => {
      const actor = authFromExtra(extra, "platform:read", ["admin", "editor", "press", "community", "auditor"]);
      const snapshot = await platform.snapshot();
      const canReadPersonalData = includePersonalData && actor.roles.includes("admin");
      if (canReadPersonalData) return textResult({ snapshot });
      return textResult({
        snapshot: {
          ...snapshot,
          photographers: snapshot.photographers.map(
            ({ id, name, city, specialties, status, createdAt, updatedAt }) => ({
              id,
              name,
              city,
              specialties,
              status,
              createdAt,
              updatedAt,
            }),
          ),
          coverageRequests: snapshot.coverageRequests.map(
            ({ id, eventId, title, city, deadlineAt, status, createdAt, updatedAt }) => ({
              id,
              eventId,
              title,
              city,
              deadlineAt,
              status,
              createdAt,
              updatedAt,
            }),
          ),
          coverageApplications: snapshot.coverageApplications.map(
            ({ id, requestId, photographerId, status, createdAt, updatedAt }) => ({
              id,
              requestId,
              photographerId,
              status,
              createdAt,
              updatedAt,
            }),
          ),
          transportRequests: snapshot.transportRequests.map(
            ({ id, eventId, offerId, partySize, status, createdAt, updatedAt }) => ({
              id,
              eventId,
              offerId,
              partySize,
              status,
              createdAt,
              updatedAt,
            }),
          ),
          insuranceRequests: snapshot.insuranceRequests.map(
            ({ id, eventId, coverageType, coverageTypes, startsAt, endsAt, status, createdAt, updatedAt }) => ({
              id,
              eventId,
              coverageType,
              coverageTypes,
              startsAt,
              endsAt,
              status,
              createdAt,
              updatedAt,
            }),
          ),
          forumThreads: snapshot.forumThreads.map(({ id, eventId, title, status, createdAt, updatedAt }) => ({
            id,
            eventId,
            title,
            status,
            createdAt,
            updatedAt,
          })),
          forumPosts: snapshot.forumPosts.map(({ id, threadId, status, createdAt, updatedAt }) => ({
            id,
            threadId,
            status,
            createdAt,
            updatedAt,
          })),
        },
      });
    },
  );

  registerTool(
    "gestionar_operacion_plataforma",
    {
      title: "Gestionar operación de plataforma",
      description:
        "Crea y actualiza perfiles, búsquedas, postulaciones, traslados, seguros, conversaciones y elementos del catálogo. Las altas aceptan idempotencyKey; si se omite, el servidor deduplica por usuario, acción y datos normalizados. El servidor valida los datos con el esquema de dominio y limita cada acción por rol.",
      inputSchema: {
        action: z.enum([
          "create_photographer",
          "create_coverage_request",
          "create_coverage_application",
          "create_transport_offer",
          "create_transport_request",
          "create_insurance_request",
          "create_forum_thread",
          "create_forum_post",
          "create_marketplace_listing",
          "update_photographer",
          "update_coverage_request",
          "update_coverage_application",
          "update_transport_offer",
          "update_transport_request",
          "update_insurance_request",
          "update_forum_thread",
          "update_forum_post",
          "update_marketplace_listing",
        ]),
        resourceId: z.string().uuid().optional(),
        data: z.record(z.string(), z.unknown()).default({}),
        idempotencyKey: idempotencyKeySchema.optional(),
      },
      outputSchema: z.object({ item: z.unknown() }),
      annotations: { destructiveHint: false, idempotentHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["platform:write"] }, { type: "oauth2", scopes: ["capabilities:role-derived"] }] },
    },
    async ({ action, resourceId, data, idempotencyKey }, extra) => {
      const actor = authFromExtra(extra, "platform:write");
      const allowedRoles: Record<string, readonly string[]> = {
        create_photographer: ["admin", "editor", "directory"],
        create_coverage_request: ["admin", "editor", "press", "community"],
        create_coverage_application: ["admin", "editor", "press", "community"],
        create_transport_offer: ["admin", "editor", "community"],
        create_transport_request: ["admin", "editor", "community"],
        create_insurance_request: ["admin", "editor", "press", "community"],
        create_forum_thread: ["admin", "editor", "community"],
        create_forum_post: ["admin", "editor", "community"],
        create_marketplace_listing: ["admin", "editor"],
        update_photographer: ["admin", "editor", "directory"],
        update_coverage_request: ["admin", "editor", "press", "community"],
        update_coverage_application: ["admin", "editor", "press", "community"],
        update_transport_offer: ["admin", "editor", "community"],
        update_transport_request: ["admin", "editor", "community"],
        update_insurance_request: ["admin", "editor", "press", "community"],
        update_forum_thread: ["admin", "editor", "community"],
        update_forum_post: ["admin", "editor", "community"],
        update_marketplace_listing: ["admin", "editor"],
      };
      if (!allowedRoles[action]?.some((role) => actor.roles.includes(role))) {
        throw new Error("Tu usuario no tiene permiso para esta operación de plataforma");
      }
      const createAction = action.startsWith("create_");
      let normalizedInput: unknown;
      if (createAction) {
        switch (action) {
          case "create_photographer":
            normalizedInput = photographerProfileSchema.parse({ ...data, status: "pending" });
            break;
          case "create_coverage_request":
            normalizedInput = coverageRequestSchema.parse({ ...data, status: "open" });
            break;
          case "create_coverage_application":
            normalizedInput = coverageApplicationSchema.parse({ ...data, status: "pending" });
            break;
          case "create_transport_offer":
            normalizedInput = transportOfferSchema.parse({ ...data, status: "open" });
            break;
          case "create_transport_request":
            normalizedInput = transportRequestSchema.parse({ ...data, status: "new" });
            break;
          case "create_insurance_request":
            normalizedInput = insuranceRequestSchema.parse({ ...data, status: "new" });
            break;
          case "create_forum_thread":
            normalizedInput = forumThreadSchema.parse({ ...data, status: "visible" });
            break;
          case "create_forum_post":
            normalizedInput = forumPostSchema.parse({ ...data, status: "visible" });
            break;
          case "create_marketplace_listing":
            normalizedInput = marketplaceListingSchema.parse(data);
            break;
        }
      }
      const requireId = () => {
        if (!resourceId) throw new Error("Falta el ID del recurso");
        return resourceId;
      };
      let operationKey: string | undefined;
      if (createAction) {
        const secret = process.env.JWT_SECRET;
        if (!secret) throw new Error("No se puede asegurar el reintento de esta operación ahora");
        const requestHash = createHmac("sha256", secret)
          .update(JSON.stringify({ action, data: normalizedInput }))
          .digest("hex");
        const requestIdentity = idempotencyKey ?? requestHash;
        operationKey = createHash("sha256")
          .update(`mcp-platform:${actor.userId}:${action}:${requestIdentity}`)
          .digest("hex");
        const operation = await press.beginIdempotentOperation(operationKey, requestHash);
        if (operation.status === "conflict" || operation.status === "pending")
          throw new IdempotentOperationError(operation.status);
        if (operation.status === "completed") return textResult({ item: operation.result as Record<string, unknown> });
      }
      let item: unknown;
      switch (action) {
        case "create_photographer":
          item = await platform.createPhotographer(normalizedInput);
          break;
        case "create_coverage_request":
          item = await platform.createCoverageRequest(normalizedInput);
          break;
        case "create_coverage_application":
          item = await platform.createCoverageApplication(normalizedInput);
          break;
        case "create_transport_offer":
          item = await platform.createTransportOffer(normalizedInput);
          break;
        case "create_transport_request":
          item = await platform.createTransportRequest(normalizedInput);
          break;
        case "create_insurance_request":
          item = await platform.createInsuranceRequest(normalizedInput);
          break;
        case "create_forum_thread":
          item = await platform.createForumThread(normalizedInput);
          break;
        case "create_forum_post":
          item = await platform.createForumPost(normalizedInput);
          break;
        case "create_marketplace_listing":
          item = await platform.createMarketplaceListing(normalizedInput);
          break;
        case "update_photographer":
          item = await platform.updatePhotographer(requireId(), data);
          break;
        case "update_coverage_request":
          item = await platform.updateCoverageRequest(requireId(), data);
          break;
        case "update_coverage_application":
          item = await platform.updateCoverageApplication(requireId(), data);
          break;
        case "update_transport_offer":
          item = await platform.updateTransportOffer(requireId(), data);
          break;
        case "update_transport_request":
          item = await platform.updateTransportRequest(requireId(), data);
          break;
        case "update_insurance_request":
          item = await platform.updateInsuranceRequest(requireId(), data);
          break;
        case "update_forum_thread":
          item = await platform.updateForumThread(requireId(), data);
          break;
        case "update_forum_post":
          item = await platform.updateForumPost(requireId(), data);
          break;
        case "update_marketplace_listing":
          item = await platform.updateMarketplaceListing(requireId(), data);
          break;
      }
      if (!item) throw new Error("El recurso de plataforma no existe");
      if (createAction) {
        const resource = item as { id?: string; status?: string; active?: boolean };
        const minimalItem = {
          id: resource.id,
          ...(resource.status ? { status: resource.status } : {}),
          ...(typeof resource.active === "boolean" ? { active: resource.active } : {}),
        };
        await press.completeIdempotentOperation(operationKey!, minimalItem);
        return textResult({ item: minimalItem });
      }
      return textResult({ item, operatedBy: actor.userId });
    },
  );

  return server;
};

const withMcpAuthFailureLogging =
  (auth: RequestHandler): RequestHandler =>
  (request, response, next) => {
    const startedAt = Date.now();
    let forwardedToNext = false;
    response.once("finish", () => {
      const status = response.statusCode;
      if (forwardedToNext || status < 400) return;
      const requestContext = request as express.Request & { correlationId?: string };
      log("warn", "mcp_auth_rejected", {
        correlationId: requestContext.correlationId,
        method: request.method,
        status,
        durationMs: Date.now() - startedAt,
      });
    });
    auth(request, response, (error) => {
      forwardedToNext = true;
      next(error);
    });
  };

export const mountRemoteMcp = (
  app: Express,
  manager: ContentManager,
  press: PressManager,
  directory: DirectoryManager,
  store: McpOAuthStore,
  users: UserDirectory,
  publicUrl: URL,
  editorialVoice?: EditorialVoiceRepository,
  socialTemplates?: SocialTemplateRepository,
  mailbox?: MailRepository,
  instagramTrustedCollaborators?: InstagramTrustedCollaboratorStore,
  instagramConnections?: InstagramConnectionStore,
  socialSeries?: SocialSeriesRepository,
  platform: PlatformManager = new PlatformManager(),
  aiNews?: AiNewsManager,
  bugReports?: BugReportManager,
  media?: MediaAssetService,
  editorialCatalogStore?: EditorialCatalogRepository,
  eventsFeed: Pick<EventsFeed, "list"> = new EventsFeed(),
) => {
  const resourceUrl = new URL("/mcp", publicUrl);
  const provider = new McpOAuthProvider({ store, users, resourceUrl, issuerUrl: publicUrl });
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  const auth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [],
    resourceMetadataUrl,
    expectedResource: resourceUrl,
  });

  app.use(express.urlencoded({ extended: false }));
  app.use("/authorize", async (request, response, next) => {
    const actor = await actorFromRequest(request);
    if (!actor) {
      const returnTo = oauthReturnPath(request.originalUrl, publicUrl);
      if (!returnTo) {
        response.status(400).type("html").send("<p>La solicitud OAuth no es válida.</p>");
        return;
      }
      response.redirect(303, `/oauth/login?return_to=${encodeURIComponent(returnTo)}`);
      return;
    }
    response.locals.afterstageActor = actor;
    next();
  });
  app.use("/.well-known/oauth-authorization-server", (_request, response) => {
    response.json({
      ...createOAuthMetadata({
        provider,
        issuerUrl: publicUrl,
        baseUrl: publicUrl,
        serviceDocumentationUrl: new URL("/politica-editorial", publicUrl),
        scopesSupported: [...mcpScopes],
      }),
      issuer: publicUrl.href,
      // The authorization flow currently guarantees `iss` on successful
      // approvals, but not on every possible OAuth error response. Do not
      // advertise RFC 9207 issuer identification until that guarantee is
      // complete; ChatGPT will use the callback-specific redirect instead.
      authorization_response_iss_parameter_supported: false,
    });
  });
  app.get("/.well-known/oauth-protected-resource/mcp", (_request, response) => {
    response.json({
      resource: resourceUrl.href,
      authorization_servers: [publicUrl.href],
      scopes_supported: [...mcpScopes],
      resource_name: "Afterstage",
      resource_documentation: new URL("/politica-editorial", publicUrl).href,
    });
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      baseUrl: publicUrl,
      resourceServerUrl: resourceUrl,
      resourceName: "Afterstage",
      serviceDocumentationUrl: new URL("/politica-editorial", publicUrl),
      scopesSupported: [...mcpScopes],
    }),
  );
  // Some MCP clients probe the origin-level RFC 9728 path before trying the
  // resource-specific `/mcp` path. Keep both discovery URLs equivalent.
  app.get("/.well-known/oauth-protected-resource", (_request, response) => {
    response.json({
      resource: resourceUrl.href,
      authorization_servers: [publicUrl.href],
      scopes_supported: [...mcpScopes],
      resource_name: "Afterstage",
      resource_documentation: new URL("/politica-editorial", publicUrl).href,
    });
  });
  app.get("/oauth/login", (request, response) => {
    const returnTo = oauthReturnPath(request.query.return_to, publicUrl);
    if (!returnTo) {
      response.status(400).type("html").send("<p>El retorno de autenticación no es válido.</p>");
      return;
    }
    response.set("Cache-Control", "no-store").type("html").send(renderOAuthLogin(returnTo));
  });
  const oauthLoginRateLimit = createDistributedLoginRateLimit(users);
  app.post("/oauth/login", requireSecureTransport, oauthLoginRateLimit, async (request, response, next) => {
    try {
      const input = z
        .object({
          return_to: z.string().min(1).max(4000),
          identifier: z.string().min(1).max(180),
          password: z.string().min(1).max(200),
          "cf-turnstile-response": z.string().max(4096).optional(),
        })
        .parse(request.body);
      const returnTo = oauthReturnPath(input.return_to, publicUrl);
      if (!returnTo) {
        response.status(400).type("html").send("<p>El retorno de autenticación no es válido.</p>");
        return;
      }
      if (isLoginCaptchaRequired(request)) {
        let siteKey: string;
        try {
          const configuredSiteKey = loginCaptchaSiteKey();
          if (!configuredSiteKey) throw new LoginCaptchaUnavailable();
          siteKey = configuredSiteKey;
        } catch {
          response
            .status(503)
            .set("Cache-Control", "no-store")
            .type("html")
            .send("<p>La protección adicional de acceso no está disponible. Intentá más tarde.</p>");
          return;
        }
        if (!input["cf-turnstile-response"]) {
          response
            .status(428)
            .set("Cache-Control", "no-store")
            .type("html")
            .send(renderOAuthLogin(returnTo, "Completá la verificación adicional para continuar.", siteKey));
          return;
        }
        try {
          const verified = await verifyAdaptiveLoginCaptcha(input["cf-turnstile-response"], request.ip);
          if (!verified) {
            response
              .status(400)
              .set("Cache-Control", "no-store")
              .type("html")
              .send(renderOAuthLogin(returnTo, "La verificación venció o no fue válida. Intentá nuevamente.", siteKey));
            return;
          }
        } catch {
          response
            .status(503)
            .set("Cache-Control", "no-store")
            .type("html")
            .send("<p>La protección adicional de acceso no está disponible. Intentá más tarde.</p>");
          return;
        }
      }
      const user = await authenticateUser(input.identifier, input.password, users);
      if (!user) {
        response
          .status(401)
          .set("Cache-Control", "no-store")
          .type("html")
          .send(renderOAuthLogin(returnTo, "Las credenciales de Afterstage no son válidas."));
        return;
      }
      const accessToken = issueAccessToken(user);
      response.set("Cache-Control", "no-store");
      setAuthCookie(response, accessToken);
      response.redirect(303, returnTo);
    } catch (error) {
      next(error);
    }
  });
  app.post("/oauth/approve", async (request, response, next) => {
    try {
      const input = z
        .object({
          request_id: z.string().uuid(),
        })
        .parse(request.body);
      const actor = await actorFromRequest(request);
      if (!actor) {
        response
          .status(401)
          .set("Cache-Control", "no-store")
          .type("html")
          .send(
            `<p>Iniciá sesión en Afterstage antes de autorizar la conexión.</p><p><a href="/colaborador">Abrir Afterstage</a></p>`,
          );
        return;
      }
      await provider.approveAuthorization(input.request_id, actor.id, response);
    } catch (error) {
      if (error instanceof OAuthError) {
        response
          .status(400)
          .type("html")
          .send(
            `<p>No se pudo autorizar la conexión.</p><p>La solicitud pudo haber expirado o ya haber sido utilizada. Volvé a iniciar la conexión desde la aplicación que la solicitó.</p>`,
          );
        return;
      }
      next(error);
    }
  });

  app.all("/mcp", cors(), withMcpAuthFailureLogging(auth), async (request, response, next) => {
    try {
      const roles = Array.isArray(request.auth?.extra?.roles)
        ? request.auth.extra.roles.filter((role): role is string => typeof role === "string")
        : [];
      const server = createRemoteMcpServer(
        manager,
        press,
        directory,
        roles,
        editorialVoice,
        socialTemplates,
        mailbox,
        instagramTrustedCollaborators,
        instagramConnections,
        socialSeries,
        platform,
        (request as typeof request & { correlationId?: string }).correlationId,
        aiNews,
        bugReports,
        store,
        verifyCallbackChallenge,
        request.auth,
        media,
        editorialCatalogStore,
        eventsFeed,
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      next(error);
    }
  });

  return provider;
};
