import { z } from "zod";
import type { EditorialMetadata } from "./types.js";

/** Configurable editorial taxonomy. It complements, and does not replace, social templates or visual styles. */
export const editorialPillars = [
  {
    id: "actualidad",
    label: "Actualidad musical",
    examples: ["industria", "noticias", "tendencias"],
    sources: ["medios musicales", "fuentes oficiales", "sellos y artistas"],
  },
  {
    id: "lanzamientos",
    label: "Lanzamientos",
    examples: ["singles", "discos", "videos"],
    sources: ["artista o sello", "plataforma de lanzamiento", "medio musical"],
  },
  {
    id: "historia",
    label: "Historia y contexto",
    examples: ["artistas", "bandas", "discos", "escenas"],
    sources: ["entrevistas", "archivos", "medios reconocidos", "libros citables"],
  },
  {
    id: "descubrimientos",
    label: "Descubrimientos",
    examples: ["emergentes", "under", "escenas regionales"],
    sources: ["artista", "sala o festival", "medio local", "catálogo público"],
  },
  {
    id: "curiosidades",
    label: "Curiosidades documentadas",
    examples: ["procesos", "colaboraciones", "datos de archivo"],
    sources: ["entrevista atribuible", "archivo", "fuente primaria"],
  },
  {
    id: "guias",
    label: "Guías útiles y educativas",
    examples: ["escena", "géneros", "cómo escuchar", "recursos"],
    sources: ["fuentes primarias", "instituciones", "especialistas identificados"],
  },
  {
    id: "cobertura",
    label: "Cobertura",
    examples: ["festivales", "grillas", "recitales", "después del show"],
    sources: ["observación propia", "organización", "acreditación y registro"],
  },
  {
    id: "comunidad",
    label: "Participación",
    examples: ["preguntas con contexto", "recomendaciones de lectores"],
    sources: ["conversación genuina", "comunidad", "criterio editorial"],
  },
] as const;

export const editorialFormats = [
  "nota",
  "post",
  "carrusel",
  "historias",
  "guia",
  "entrevista",
  "cronica",
  "agenda-regional",
  "archivo",
] as const;
export const editorialCandidateSchema = z.object({
  id: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(240),
  pillarId: z.string().trim().min(1).max(80),
  format: z.enum(editorialFormats),
  summary: z.string().trim().max(1200).default(""),
  region: z.string().trim().max(100).default(""),
  genre: z.string().trim().max(100).default(""),
  scale: z.enum(["emergente", "independiente", "regional", "masiva", "no-especificada"]).default("no-especificada"),
  publishedAt: z.string().datetime().optional(),
  eventAt: z.string().datetime().optional(),
  evergreen: z.boolean().default(false),
  revalidatedAt: z.string().datetime().optional(),
  sources: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        url: z.string().url(),
        kind: z.enum(["primaria", "secundaria", "observacion"]),
        reliable: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(10),
  verifiedFacts: z.array(z.string().trim().min(1).max(400)).max(20).default([]),
  visual: z
    .object({
      kind: z.enum(["promo-legitima", "foto-propia", "archivo-licenciado", "grafica-original", "sin-visual"]),
      sourceUrl: z.string().url().optional(),
      rightsNote: z.string().max(300).optional(),
      credit: z.string().trim().max(200).optional(),
      rightsBasis: z.enum(["artist-provided", "licensed", "permission", "public-domain", "owned", "other"]).optional(),
      correspondence: z
        .object({
          matchesTopic: z.boolean(),
          identity: z.string().max(180),
          context: z.string().max(240),
          qualityScore: z.number().int().min(1).max(5),
          reviewedAt: z.string().datetime(),
        })
        .optional(),
      intactArtwork: z.boolean().default(false),
    })
    .default({ kind: "sin-visual", intactArtwork: false }),
  draft: z.boolean().default(true),
  published: z.boolean().default(false),
});
export type EditorialCandidate = z.infer<typeof editorialCandidateSchema>;

export function editorialCandidatePieceContract(candidate: EditorialCandidate) {
  const type: "article" | "post" | "carousel" | "story" =
    candidate.format === "post"
      ? "post"
      : candidate.format === "carrusel"
        ? "carousel"
        : candidate.format === "historias"
          ? "story"
          : "article";
  const editorialMetadata: EditorialMetadata = {
    candidateId: candidate.id,
    pillar: candidate.pillarId,
    topic: candidate.title.slice(0, 160),
    ...(candidate.region.trim() ? { city: candidate.region.trim().slice(0, 120) } : {}),
  };
  return { type, editorialMetadata };
}

export const editorialFeedSchema = z.object({
  id: z.string().trim().min(1).max(120),
  pillarId: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  url: z.string().url().max(2000),
  region: z.string().trim().max(100).default("Argentina"),
  genre: z.string().trim().max(100).default(""),
  enabled: z.boolean().default(true),
  maxItems: z.number().int().min(1).max(30).default(10),
});
export type EditorialFeed = z.infer<typeof editorialFeedSchema>;
export interface EditorialCatalogRepository {
  get(): Promise<{ catalog: typeof editorialCatalog; feeds: EditorialFeed[] }>;
  saveFeed(feed: EditorialFeed): Promise<void>;
  removeFeed(id: string): Promise<boolean>;
  saveCandidates(candidates: EditorialCandidate[]): Promise<void>;
  listCandidates(limit?: number): Promise<EditorialCandidate[]>;
}

export const editorialCatalog = {
  version: 2,
  voice: "Medio musical argentino, cercano y preciso; rioplatense natural, sin hype ni voz de gacetilla.",
  selection: {
    freshnessDays: 30,
    evergreenRevalidationDays: 90,
    staleEventDays: 2,
    requireVerifiedFacts: true,
    requirePublicSource: true,
    requireVisualRightsEvidence: true,
    neverPublishSynthetic: true,
    scoreWeights: { novelty: 0.3, timeliness: 0.25, quality: 0.3, balance: 0.15 },
    balanceIsSoft: true,
  },
  pillars: editorialPillars,
  formats: editorialFormats,
  examples: [
    "Los shows del mes",
    "Una banda para descubrir",
    "Después del show",
    "historias institucionales",
    "aniversarios con contexto",
    "guías de escucha",
    "tendencias de temporada",
  ],
  safeguards: [
    "No inventar ni completar fechas pasadas.",
    "Excluir efemérides sin relevancia y datos dudosos.",
    "Atribuir los hechos a fuentes verificables.",
    "No reproducir música ni letras.",
    "Usar visual pertinente y de procedencia/crédito documentados; no exigir que provenga de una fuente oficial.",
    "La verificación de imagen evalúa identidad, contexto y calidad; no inventa autoría ni confunde relevancia con licencia.",
    "Preservar intactos los afiches; no exigir afiche oficial para historias, descubrimientos o curiosidades.",
    "No publicar candidatos sintéticos.",
  ],
};

const day = 86_400_000;
export function rankEditorialCandidates(input: unknown[], now = new Date()) {
  const counts = new Map<string, number>();
  const parsed = input.flatMap((raw) => {
    const result = editorialCandidateSchema.safeParse(raw);
    return result.success ? [result.data] : [];
  });
  for (const candidate of parsed) counts.set(candidate.pillarId, (counts.get(candidate.pillarId) ?? 0) + 1);
  return parsed
    .map((candidate) => {
      const freshnessDate = candidate.evergreen ? candidate.revalidatedAt : candidate.publishedAt;
      const ageDays = freshnessDate ? Math.max(0, (now.getTime() - new Date(freshnessDate).getTime()) / day) : 365;
      const staleEvergreen = candidate.evergreen && ageDays > editorialCatalog.selection.evergreenRevalidationDays;
      const staleEvent = Boolean(
        candidate.eventAt &&
        new Date(candidate.eventAt).getTime() < now.getTime() - editorialCatalog.selection.staleEventDays * day,
      );
      const verified = candidate.verifiedFacts.length > 0 && candidate.sources.some((source) => source.reliable);
      const visualReady =
        candidate.visual.kind === "sin-visual" ||
        Boolean(
          candidate.visual.sourceUrl &&
          candidate.visual.rightsNote &&
          candidate.visual.credit &&
          candidate.visual.rightsBasis &&
          candidate.visual.correspondence?.matchesTopic &&
          candidate.visual.correspondence.qualityScore >= 3,
        );
      const score = Math.round(
        Math.max(0, 100 - ageDays * 3) * 0.3 +
          (staleEvent ? 0 : 75) * 0.25 +
          (verified ? 85 : 20) * 0.3 +
          Math.max(20, 100 - (counts.get(candidate.pillarId) ?? 1) * 12) * 0.15,
      );
      const eligible =
        !staleEvent && !staleEvergreen && verified && visualReady && !candidate.published && candidate.draft;
      return {
        ...candidate,
        score,
        eligible,
        reasons: [
          staleEvent ? "fecha pasada" : "",
          staleEvergreen ? "candidato evergreen requiere revalidación" : "",
          !verified ? "faltan hechos respaldados por una fuente marcada como confiable" : "",
          !visualReady ? "falta procedencia/derechos visuales" : "",
          eligible ? "lista para generar borrador de prueba" : "requiere revisión o fuente adicional",
        ].filter(Boolean),
      };
    })
    .sort((a, b) => b.score - a.score);
}
