import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  editorialCandidateSchema,
  editorialCatalog,
  editorialCandidatePieceContract,
  rankEditorialCandidates,
  type EditorialCandidate,
  type EditorialCatalogRepository,
} from "../domain/content/editorial-catalog.js";

const isPrivate = (ip: string) =>
  ip === "::1" ||
  ip.startsWith("fc") ||
  ip.startsWith("fd") ||
  ip.startsWith("fe80:") ||
  /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
const text = (value: string) =>
  value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
const tag = (xml: string, name: string) =>
  text(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i").exec(xml)?.[1] ?? "");

export class EditorialRadar {
  constructor(private readonly store: EditorialCatalogRepository) {}
  async refresh() {
    const { feeds } = await this.store.get();
    const candidates: EditorialCandidate[] = [];
    const errors: Array<{ feedId: string; reason: string }> = [];
    for (const feed of feeds.filter((item) => item.enabled)) {
      try {
        const url = new URL(feed.url);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("feed debe usar HTTPS público");
        const addresses = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
        if (!addresses.length || addresses.some(({ address }) => isPrivate(address)))
          throw new Error("host no público");
        const response = await fetch(url, {
          signal: AbortSignal.timeout(10_000),
          headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const xml = (await response.text()).slice(0, 2_000_000);
        const entries = [...xml.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)].slice(
          0,
          feed.maxItems,
        );
        for (const match of entries) {
          const entry = match[1] ?? "";
          const title = tag(entry, "title");
          const link = tag(entry, "link") || /<link\b[^>]*href=["']([^"']+)/i.exec(entry)?.[1] || "";
          if (!title || !link) continue;
          const summary = tag(entry, "description") || tag(entry, "summary") || tag(entry, "content:encoded");
          const date = tag(entry, "pubDate") || tag(entry, "published") || tag(entry, "updated");
          const parsedDate = date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : undefined;
          candidates.push(
            editorialCandidateSchema.parse({
              id: `${feed.id}:${Buffer.from(link).toString("base64url").slice(0, 100)}`,
              title,
              pillarId: feed.pillarId,
              format: "nota",
              summary: summary.slice(0, 1200),
              region: feed.region,
              genre: feed.genre,
              scale: "no-especificada",
              ...(parsedDate ? { publishedAt: parsedDate } : {}),
              sources: [{ name: feed.name, url: link, kind: "primaria" }],
              verifiedFacts: [],
              visual: { kind: "sin-visual", intactArtwork: false },
              draft: true,
              published: false,
            }),
          );
        }
      } catch (error) {
        errors.push({ feedId: feed.id, reason: error instanceof Error ? error.message : "fallo de lectura" });
      }
    }
    await this.store.saveCandidates(candidates);
    return {
      fetched: candidates.length,
      errors,
      reviewer: "GPT/Dot debe evaluar evidencia y visual; un feed por sí solo no habilita publicación.",
    };
  }
  async list(limit = 100) {
    const candidates = (await this.store.listCandidates(limit)).map((candidate) => ({
      ...candidate,
      pieceContract: editorialCandidatePieceContract(candidate),
      review: {
        sourceEvidence: candidate.sources,
        verifiedFacts: candidate.verifiedFacts,
        visual: candidate.visual,
        eligible: false,
        currentPolicy: editorialCatalog.safeguards,
        criteria: [
          "corroborar hechos con fuente primaria",
          "confirmar vigencia/fecha",
          "revisar derechos y contexto visual",
          "evaluar interés editorial y diversidad de escena/región",
        ],
        reason: "requiere revisión independiente de evidencia factual y visual",
      },
    }));
    return { catalogVersion: editorialCatalog.version, candidates };
  }
  async addEvergreen(input: unknown, now = new Date()) {
    const candidate = editorialCandidateSchema.parse(input);
    if (!candidate.evergreen) throw new Error("El candidato debe marcarse como evergreen");
    const ranked = rankEditorialCandidates([candidate], now)[0];
    if (!ranked?.eligible)
      throw new Error(
        `El candidato requiere revalidación o evidencia completa: ${ranked?.reasons.join("; ") ?? "inválido"}`,
      );
    await this.store.saveCandidates([candidate]);
    return { candidate: ranked, saved: true, published: false };
  }
}
