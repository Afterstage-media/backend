import { createHash } from "node:crypto";
import type { ContentItem } from "./types.js";

export type PublicationReadyEvent = {
  id: string;
  name: "publication.ready_for_review";
  revision: string;
  createdAt: string;
  data: { publicationId: string; revision: string };
  deliveryState: "pending";
};

/** Stable revision identity for an editorial preview that is actually reviewable. */
export const publicationReadyEventFor = (item: ContentItem): PublicationReadyEvent | undefined => {
  const hasPreview = Boolean(item.socialTemplateId && item.socialRenderedAt && item.assets.length > 0);
  const hasInstagramCopy = Boolean(item.instagramCopy.trim());
  const hasInstagramVisual =
    item.channels.includes("instagram") && item.assets.some((asset) => asset.mediaType === "image" && asset.url);
  if (item.status !== "draft" || !hasPreview || !hasInstagramCopy || !hasInstagramVisual) return undefined;

  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        title: item.title,
        summary: item.summary,
        instagramCopy: item.instagramCopy,
        templateId: item.socialTemplateId,
        templateVersion: item.socialTemplateVersion,
        templateData: item.socialTemplateData,
        assets: item.assets.map(({ url, altText, credit, photoRights }) => ({ url, altText, credit, photoRights })),
      }),
    )
    .digest("hex");
  return {
    id: `evt_${createHash("sha256").update(`${item.id}:${revision}`).digest("hex")}`,
    name: "publication.ready_for_review",
    revision,
    createdAt: item.socialRenderedAt!,
    data: { publicationId: item.id, revision },
    deliveryState: "pending",
  };
};

export const withPublicationReadyEvent = (item: ContentItem): ContentItem => {
  const event = publicationReadyEventFor(item);
  if (!event || item.publicationEvents?.some((existing) => existing.id === event.id)) return item;
  return { ...item, publicationEvents: [...(item.publicationEvents ?? []), event] };
};
