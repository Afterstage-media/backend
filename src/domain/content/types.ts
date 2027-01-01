import { z } from "zod";

export const contentStatuses = [
  "idea",
  "draft",
  "review",
  "approved",
  "scheduled",
  "publishing",
  "published",
  "failed",
] as const;

export const contentTypes = ["article", "post", "carousel", "reel", "story"] as const;
export const channels = ["website", "instagram", "facebook"] as const;

export const editorialMetadataSchema = z.object({
  candidateId: z.string().trim().min(1).max(160).optional(),
  pillar: z.string().trim().min(1).max(120).optional(),
  topic: z.string().trim().min(1).max(160).optional(),
  city: z.string().trim().min(1).max(120).optional(),
  audienceAge: z.string().trim().min(1).max(80).optional(),
  dayType: z.enum(["normal", "extra"]).optional(),
  hypothesis: z.string().trim().max(500).optional(),
  experiment: z.string().trim().max(500).optional(),
  nextStep: z.string().trim().max(500).optional(),
});
export type EditorialMetadata = z.infer<typeof editorialMetadataSchema>;

export const photoRightsInputSchema = z
  .object({
    sourceUrl: z
      .string()
      .url()
      .max(2000)
      .refine((value) => value.startsWith("https://")),
    creator: z.string().trim().min(1).max(180),
    license: z.string().trim().min(1).max(80),
    licenseVersion: z.string().trim().min(1).max(40),
    licenseUrl: z
      .string()
      .url()
      .max(2000)
      .refine((value) => value.startsWith("https://")),
    permissionType: z.enum(["license_terms", "written_permission", "owned_work", "collaborator_release"]),
    termsUrl: z
      .string()
      .url()
      .max(2000)
      .refine((value) => value.startsWith("https://")),
    evidenceUrl: z
      .string()
      .url()
      .max(2000)
      .refine((value) => value.startsWith("https://")),
    evidenceCheckedAt: z.string().datetime(),
    allowedUses: z.array(z.enum(["instagram", "commercial", "adaptation", "platform_sublicense"])).min(1),
    subjectContext: z.string().trim().min(3).max(300),
    contextType: z.enum(["event_current", "event_archive", "artist_or_subject", "illustrative_context"]),
    eventDate: z.string().date().optional(),
    documentaryPhotograph: z.boolean().default(false),
  })
  .superRefine((value, context) => {
    if (value.contextType === "event_current" && !value.eventDate) {
      context.addIssue({
        code: "custom",
        path: ["eventDate"],
        message: "La foto del evento actual requiere la fecha del evento",
      });
    }
  });

export const photoRightsSchema = photoRightsInputSchema.extend({
  review: z
    .object({
      status: z.enum(["pending", "approved", "rejected"]).default("pending"),
      reviewedBy: z.string().optional(),
      reviewerKind: z.enum(["human", "ai"]).optional(),
      idempotencyKey: z.string().trim().min(8).max(128).optional(),
      reviewedAt: z.string().datetime().optional(),
      relevanceNotes: z.string().max(1000).optional(),
      isAuthenticPhotoVerified: z.boolean().optional(),
      contextVerified: z.boolean().optional(),
      isLicenseVerified: z.boolean().optional(),
    })
    .default({ status: "pending" }),
});

export const imageInputSchema = z.object({
  base64: z.string().trim().min(1).max(30_000_000),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]).optional(),
  filename: z.string().trim().max(255).optional(),
  altText: z.string().max(500).default(""),
  credit: z.string().max(500).default(""),
  photoRights: photoRightsInputSchema.optional(),
});

export const assetSchema = z.object({
  id: z.string(),
  url: z
    .string()
    .url()
    .refine((value) => /^https?:\/\//i.test(value), "La URL debe usar HTTP o HTTPS")
    .default(""),
  localPath: z.string().max(1000).default(""),
  mediaType: z.enum(["image", "video"]).default("image"),
  altText: z.string().default(""),
  credit: z.string().default(""),
  photoRights: photoRightsSchema.optional(),
  storage: z.enum(["local", "r2", "s3"]).optional(),
  key: z.string().max(512).optional(),
  mediaAssetId: z.string().max(100).optional(),
});

export const contentInputSchema = z.object({
  type: z.enum(contentTypes).default("article"),
  title: z.string().min(1).max(180),
  slug: z.string().max(220).optional(),
  summary: z.string().max(600).default(""),
  body: z.string().default(""),
  status: z.enum(contentStatuses).default("draft"),
  channels: z.array(z.enum(channels)).default(["website", "instagram"]),
  assets: z.array(assetSchema).default([]),
  instagramCopy: z.string().max(2200).default(""),
  facebookCopy: z.string().default(""),
  tags: z.array(z.string().max(80)).default([]),
  scheduledAt: z.string().datetime().nullable().default(null),
  notes: z.string().default(""),
  author: z.string().max(180).default(""),
  photographer: z.string().max(180).default(""),
  source: z.string().max(500).default(""),
  seoTitle: z.string().max(180).default(""),
  seoDescription: z.string().max(320).default(""),
  canonicalUrl: z.string().url().or(z.literal("")).default(""),
  featured: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  socialTemplateId: z.string().max(120).optional(),
  socialTemplateVersion: z.number().int().positive().optional(),
  socialTemplateData: z.record(z.string(), z.string().max(500)).optional(),
  socialRenderedAt: z.string().datetime().nullable().optional(),
  socialRenderExpectedUpdatedAt: z.string().datetime().optional(),
  socialRenderSourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  visualSource: z.enum(["brand_graphic", "photograph"]).optional(),
  editorialMetadata: editorialMetadataSchema.optional(),
  requiresRealPhoto: z.boolean().optional(),
  socialSlides: z
    .array(z.object({ text: z.string().max(180), source: assetSchema }))
    .max(9)
    .optional(),
});

export const contentPatchSchema = contentInputSchema.partial().extend({
  instagramDailyExtraReason: z.string().trim().min(10).max(500).optional(),
  instagramDailyExtraMax: z.number().int().min(1).max(4).optional(),
  instagramDailyExtraSpacingHours: z.number().min(0).max(24).optional(),
});

export const agentNoteInputSchema = z.object({
  title: z.string().trim().min(1).max(180),
  summary: z.string().max(600).default(""),
  body: z.string().trim().min(1).max(50_000),
  instagramCopy: z.string().max(2_200).default(""),
  facebookCopy: z.string().default(""),
  channels: z.array(z.enum(channels)).default(["website", "instagram"]),
  tags: z.array(z.string().max(80)).default([]),
  source: z.string().max(500).default(""),
  images: z.array(imageInputSchema).max(10).default([]),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});

export type ContentInput = z.infer<typeof contentInputSchema>;
export type ContentPatch = z.infer<typeof contentPatchSchema>;
export type AgentNoteInput = z.infer<typeof agentNoteInputSchema>;
export type ImageInput = z.infer<typeof imageInputSchema>;
export type ContentStatus = (typeof contentStatuses)[number];
export type Channel = (typeof channels)[number];

export type ContentItem = ContentInput & {
  id: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  remoteIds: Partial<Record<Channel, string>>;
  lastError: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  containerId: string | null;
  publishedMediaId: string | null;
  instagramDailyExtraReason?: string;
  instagramDailyExtraMax?: number;
  instagramDailyExtraSpacingHours?: number;
  instagramPublicationState?: "attempting" | "uncertain" | "published" | null;
  viewCount?: number;
  instagramMetrics?: InstagramMetrics | null;
  instagramMediaPublishedAt?: string | null;
  instagramRemoval?: {
    status: "owner_reported" | "removed";
    mediaId: string;
    actorId: string;
    reason: string;
    reportedAt: string;
    removedAt?: string;
    remoteOutcome?: "deleted" | "already_absent";
    verification?: {
      status: "verified_present" | "verified_absent" | "unverified";
      checkedAt: string;
      permalink?: string;
      reason?: string;
    };
  } | null;
  instagramRemovalAttempt?: { attemptId: string; startedAt: string } | null;
  instagramMetricObservations?: InstagramMetricObservation[];
  publicationEvents?: import("./publication-events.js").PublicationReadyEvent[];
  editorialAiReview?: {
    decision: "accepted" | "rejected";
    revision: string;
    reason: string;
    reviewerId: string;
    idempotencyKey: string;
    reviewedAt: string;
  };
};

export type InstagramMetrics = {
  likes: number;
  comments: number;
  saves: number;
  shares: number;
  reach: number;
  impressions: number;
  plays: number;
  totalInteractions: number;
  fetchedAt: string;
  observed?: (keyof Omit<InstagramMetrics, "fetchedAt" | "observed">)[];
};

export type InstagramMetricObservation = {
  mediaId: string;
  publishedAt: string;
  metrics: InstagramMetrics;
};

export type InstagramAccountObservation = {
  accountId: string;
  followers: number;
  fetchedAt: string;
};

export type Database = {
  contents: ContentItem[];
  instagramDailyQuotas?: Record<string, string>;
  instagramDailyExtraQuotas?: Record<string, { id: string; scheduledAt: string }>;
  instagramAccountObservations?: InstagramAccountObservation[];
};

export const slugify = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
