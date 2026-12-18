import { createHash } from "node:crypto";
import type { ContentItem } from "./types.js";

export type PublicationReadyEvent = {
  id: string;
  name: "publication.ready_for_review";
  revision: string;
  createdAt: string;
  data: { publicationId: string; revision: string };
};

export const publicationRevisionFor = (item: ContentItem): string | undefined => {
  const hasPreview = Boolean(item.socialTemplateId && item.socialRenderedAt && item.assets.length > 0);
  const hasInstagramCopy = Boolean(item.instagramCopy.trim());
  const hasInstagramVisual =
    item.channels.includes("instagram") && item.assets.some((asset) => asset.mediaType === "image" && asset.url);
  if (!hasPreview || !hasInstagramCopy || !hasInstagramVisual) return undefined;

  return createHash("sha256")
    .update(
      JSON.stringify({
        title: item.title,
        summary: item.summary,
        instagramCopy: item.instagramCopy,
        tags: item.tags,
        source: item.source,
        templateId: item.socialTemplateId,
        templateVersion: item.socialTemplateVersion,
        templateData: item.socialTemplateData,
        visualSource: item.visualSource,
        requiresRealPhoto: item.requiresRealPhoto,
        assets: item.assets.map(({ url, altText, credit, photoRights }) => ({ url, altText, credit, photoRights })),
      }),
    )
    .digest("hex");
};

/** Stable revision identity for an editorial preview that is actually reviewable. */
export const publicationReadyEventFor = (item: ContentItem): PublicationReadyEvent | undefined => {
  if (item.status !== "draft") return undefined;
  const revision = publicationRevisionFor(item);
  if (!revision) return undefined;
  return {
    id: `evt_${createHash("sha256").update(`${item.id}:${revision}`).digest("hex")}`,
    name: "publication.ready_for_review",
    revision,
    createdAt: item.updatedAt,
    data: { publicationId: item.id, revision },
  };
};

export const withPublicationReadyEvent = (item: ContentItem): ContentItem => {
  const event = publicationReadyEventFor(item);
  if (!event || item.publicationEvents?.some((existing) => existing.id === event.id)) return item;
  return { ...item, publicationEvents: [...(item.publicationEvents ?? []), event] };
};
