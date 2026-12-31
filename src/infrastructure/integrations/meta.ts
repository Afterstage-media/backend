import type { ContentItem, InstagramMetrics } from "../../domain/content/types.js";
import type { InstagramConnectionStore } from "../persistence/instagram-connections.js";
import { MediaGateway } from "./media-gateway.js";

type MetaResult = {
  instagram?: string;
  facebook?: string;
  containerId?: string;
};

type GraphHost = "facebook" | "instagram";

export type InstagramDeleteResult =
  | { status: "deleted"; mediaId: string }
  | { status: "unsupported_connection"; reason: string }
  | { status: "not_found"; mediaId: string };

export type InstagramRemovalVerification =
  | { status: "visible"; mediaId: string; permalink?: string }
  | { status: "confirmed_absent"; mediaId: string }
  | { status: "unsupported_connection"; reason: string };

export class InstagramDeleteError extends Error {
  constructor(
    message: string,
    readonly outcome: "failed" | "uncertain" = "failed",
  ) {
    super(message);
  }
}

/** A request is invalid before it reaches Meta and cannot become valid by retrying. */
export class InstagramMediaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstagramMediaValidationError";
  }
}

const instagramCaption = (item: ContentItem): string => {
  if (item.instagramCopy.trim()) return item.instagramCopy;
  const completeNote = [item.title, item.summary, item.body].filter(Boolean).join("\n\n");
  if (completeNote.length <= 2_200) return completeNote;
  return `${completeNote.slice(0, 2_197).trimEnd()}…`;
};

const graphUrl = (path: string, host: GraphHost = "facebook") => {
  const version = process.env.META_API_VERSION ?? "v24.0";
  const base = host === "instagram" ? "https://graph.instagram.com" : "https://graph.facebook.com";
  return `${base}/${version}/${path.replace(/^\//, "")}`;
};

const graphPost = async (
  path: string,
  fields: Record<string, string>,
  host: GraphHost = "facebook",
): Promise<Record<string, unknown>> => {
  const response = await fetch(graphUrl(path, host), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(60_000),
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok || result.error) {
    const error = result.error as { message?: string; code?: number } | undefined;
    throw new Error(`Meta Graph API ${error?.code ?? response.status}: ${error?.message ?? "error desconocido"}`);
  }
  return result;
};

const graphGet = async (
  path: string,
  token: string,
  host: GraphHost = "facebook",
): Promise<Record<string, unknown>> => {
  const url = new URL(graphUrl(path, host));
  url.searchParams.set("access_token", token);
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok || result.error) throw new Error("No se pudo consultar el estado del contenedor de Instagram");
  return result;
};

const graphGetForDelete = async (mediaId: string, token: string): Promise<Record<string, unknown> | undefined> => {
  const url = new URL(graphUrl(encodeURIComponent(mediaId), "facebook"));
  url.searchParams.set("fields", "id,owner,media_type,permalink");
  url.searchParams.set("access_token", token);
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const result = (await response.json()) as Record<string, unknown>;
  if (response.status === 404) return undefined;
  if (!response.ok || result.error)
    throw new InstagramDeleteError("Meta no pudo verificar la publicación de Instagram");
  return result;
};

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} no está configurada`);
  return value;
};

export class MetaPublisher {
  constructor(
    private readonly media = new MediaGateway(),
    private readonly instagramConnections?: InstagramConnectionStore,
  ) {}

  private async instagramCredentials(
    requireAccount = true,
  ): Promise<{ accountId: string; accessToken: string; host: GraphHost }> {
    const connection = await this.instagramConnections?.getDefault();
    if (connection)
      return {
        accountId: connection.accountId,
        accessToken: connection.accessToken,
        host: connection.apiHost ?? "instagram",
      };
    const accessToken = requireEnv("META_ACCESS_TOKEN");
    const accountId =
      process.env.META_INSTAGRAM_ACCOUNT_ID ?? (requireAccount ? requireEnv("META_INSTAGRAM_ACCOUNT_ID") : "");
    return {
      accountId,
      accessToken,
      host: "facebook",
    };
  }

  async getInstagramAccountObservation(): Promise<
    import("../../domain/content/types.js").InstagramAccountObservation | null
  > {
    const { accountId, accessToken, host } = await this.instagramCredentials();
    const result = await graphGet(`${encodeURIComponent(accountId)}?fields=followers_count`, accessToken, host);
    const followers = result.followers_count;
    if (typeof followers !== "number" || !Number.isSafeInteger(followers) || followers < 0) return null;
    return { accountId, followers, fetchedAt: new Date().toISOString() };
  }

  async deleteInstagramMedia(mediaId: string): Promise<InstagramDeleteResult> {
    if (!mediaId.trim()) throw new Error("La nota no tiene un ID remoto de Instagram");
    const connection = await this.instagramConnections?.getDefault();
    const deletionAuthorization = connection
      ? await this.instagramConnections?.getDeletionAuthorization?.(connection.accountId)
      : undefined;
    if (!connection || !deletionAuthorization) {
      return {
        status: "unsupported_connection",
        reason: "Falta la autorización de eliminación consentida con Facebook Login para esta cuenta.",
      };
    }
    const requiredScopes = ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"];
    if (
      deletionAuthorization.accountId !== connection.accountId ||
      !requiredScopes.every((scope) => deletionAuthorization.scopes.includes(scope))
    ) {
      return {
        status: "unsupported_connection",
        reason:
          "La autorización no coincide con la cuenta conectada o no tiene los permisos de eliminación documentados por Meta.",
      };
    }
    const current = await graphGetForDelete(mediaId, deletionAuthorization.accessToken);
    if (!current) return { status: "not_found", mediaId };
    if (String(current.id ?? "") !== mediaId)
      throw new InstagramDeleteError("Meta devolvió un medio distinto al solicitado");
    if (String(current.owner ?? "") !== (deletionAuthorization.providerAccountId ?? connection.accountId)) {
      throw new InstagramDeleteError("La publicación no pertenece a la cuenta de Instagram conectada");
    }
    const url = new URL(graphUrl(encodeURIComponent(mediaId), "facebook"));
    url.searchParams.set("access_token", deletionAuthorization.accessToken);
    let response: Response;
    try {
      response = await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new InstagramDeleteError(
        "El resultado de eliminación en Meta es incierto; no se actualizó el estado local",
        "uncertain",
      );
    }
    const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || result.error) {
      throw new InstagramDeleteError("Meta rechazó la eliminación de la publicación de Instagram");
    }
    if (result.success !== true || String(result.deleted_id ?? "") !== mediaId) {
      throw new InstagramDeleteError("Meta no confirmó la eliminación del medio solicitado", "uncertain");
    }
    return { status: "deleted", mediaId };
  }

  async verifyInstagramRemoval(mediaId: string): Promise<InstagramRemovalVerification> {
    if (!mediaId.trim()) throw new Error("La nota no tiene un ID remoto de Instagram");
    const connection = await this.instagramConnections?.getDefault();
    const authorization = connection
      ? await this.instagramConnections?.getDeletionAuthorization?.(connection.accountId)
      : undefined;
    if (!connection || !authorization) {
      return {
        status: "unsupported_connection",
        reason: "Falta la autorización de eliminación consentida con Facebook Login para esta cuenta.",
      };
    }
    if (
      authorization.accountId !== connection.accountId ||
      !["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"].every((scope) =>
        authorization.scopes.includes(scope),
      )
    ) {
      return {
        status: "unsupported_connection",
        reason: "La autorización no coincide con la cuenta conectada o le faltan permisos de Page/lectura requeridos.",
      };
    }
    const item = await graphGetForDelete(mediaId, authorization.accessToken);
    if (!item) return { status: "confirmed_absent", mediaId };
    if (String(item.id ?? "") !== mediaId)
      throw new InstagramDeleteError("Meta devolvió un medio distinto al solicitado");
    if (String(item.owner ?? "") !== (authorization.providerAccountId ?? connection.accountId))
      throw new InstagramDeleteError("La publicación no pertenece a la cuenta de Instagram conectada");
    return {
      status: "visible",
      mediaId,
      ...(typeof item.permalink === "string" ? { permalink: item.permalink } : {}),
    };
  }

  async getInstagramMetrics(
    mediaId: string,
    dryRun = false,
    type: ContentItem["type"] = "post",
  ): Promise<InstagramMetrics> {
    if (!mediaId) throw new Error("La publicación no tiene un ID remoto de Instagram");
    if (dryRun)
      return {
        likes: 0,
        comments: 0,
        saves: 0,
        shares: 0,
        reach: 0,
        impressions: 0,
        plays: 0,
        totalInteractions: 0,
        fetchedAt: new Date().toISOString(),
      };
    const { accessToken: token, host } = await this.instagramCredentials(false);
    const query = type === "story" ? "reach" : "reach,saved,shares,likes,comments,total_interactions";
    const resource = `${encodeURIComponent(mediaId)}/insights?metric=`;
    type Insight = { name?: string; values?: Array<{ value?: number }>; total_value?: { value?: number } };
    let values: Insight[];
    try {
      const result = await graphGet(resource + query, token, host);
      values = (result.data as Insight[] | undefined) ?? [];
    } catch (error) {
      if (type === "story") throw error;
      // Some formats or permissions reject a combined request. Confirm reach first so
      // authentication failures do not trigger additional requests.
      const reach = await graphGet(resource + "reach", token, host);
      values = (reach.data as Insight[] | undefined) ?? [];
      const other = await Promise.allSettled(
        ["saved", "shares", "likes", "comments", "total_interactions"].map((name) =>
          graphGet(resource + name, token, host),
        ),
      );
      for (const entry of other) {
        if (entry.status === "fulfilled") values.push(...((entry.value.data as Insight[] | undefined) ?? []));
      }
    }
    const valueOf = (entry: Insight | undefined) => entry?.values?.[0]?.value ?? entry?.total_value?.value;
    const names = {
      likes: "likes",
      comments: "comments",
      saves: "saved",
      shares: "shares",
      reach: "reach",
      impressions: "impressions",
      plays: "plays",
      totalInteractions: "total_interactions",
    } as const;
    const observed = (Object.keys(names) as (keyof typeof names)[]).filter((name) =>
      values.some(
        (entry) => entry.name === names[name] && Number.isFinite(valueOf(entry)) && (valueOf(entry) ?? -1) >= 0,
      ),
    );
    if (!observed.length) throw new Error("Meta no devolvió métricas para esta publicación");
    const metric = (name: string) => valueOf(values.find((entry) => entry.name === name)) ?? 0;
    return {
      likes: metric("likes"),
      comments: metric("comments"),
      saves: metric("saved"),
      shares: metric("shares"),
      reach: metric("reach"),
      impressions: metric("impressions"),
      plays: metric("plays"),
      totalInteractions: metric("total_interactions"),
      observed,
      fetchedAt: new Date().toISOString(),
    };
  }

  async publish(
    item: ContentItem,
    dryRun = false,
    onContainerCreated?: (containerId: string) => Promise<void>,
    onInstagramPublishAttempt?: () => Promise<void>,
    onInstagramPublished?: (mediaId: string) => Promise<void>,
  ): Promise<MetaResult> {
    // A rendered story is already a single flattened image. Its useful alt text
    // describes the photograph, so it does not carry the carousel-only
    // `[Plantilla:...]` marker used to distinguish rendered carousel slides from
    // source photos. Filtering it here silently erased the only Story asset.
    const publication =
      item.socialTemplateId && item.type !== "story"
        ? { ...item, assets: item.assets.filter((asset) => asset.altText.startsWith("[Plantilla:")) }
        : item;
    if (publication.channels.includes("instagram") && !publication.assets.length) {
      throw new InstagramMediaValidationError("Instagram requiere al menos una imagen con URL pública");
    }
    if (publication.channels.includes("instagram") && publication.type === "story" && publication.assets.length !== 1) {
      throw new InstagramMediaValidationError("Las Stories de Instagram requieren un único medio");
    }
    if (
      publication.channels.includes("instagram") &&
      publication.type === "reel" &&
      (publication.assets.length !== 1 || publication.assets[0]?.mediaType !== "video")
    ) {
      throw new InstagramMediaValidationError("Los Reels de Instagram requieren un único video");
    }
    if (dryRun) {
      return Object.fromEntries(
        publication.channels
          .filter((channel) => channel !== "website")
          .map((channel) => [channel, `dry-run-${item.id}`]),
      );
    }

    const needsRemoteMedia = publication.channels.includes("instagram") || publication.channels.includes("facebook");
    const prepared = needsRemoteMedia ? await this.media.resolveAssets(publication) : publication;
    if (needsRemoteMedia) await this.media.validateAssets(prepared);
    if (!needsRemoteMedia) return {};

    const result: MetaResult = {};
    if (prepared.channels.includes("instagram")) {
      const instagram = await this.publishInstagram(
        prepared,
        onContainerCreated,
        onInstagramPublishAttempt,
        onInstagramPublished,
      );
      result.instagram = instagram.publishedId;
      result.containerId = instagram.containerId;
    }
    if (prepared.channels.includes("facebook")) result.facebook = await this.publishFacebook(prepared);
    return result;
  }

  private async publishInstagram(
    item: ContentItem,
    onContainerCreated?: (containerId: string) => Promise<void>,
    onInstagramPublishAttempt?: () => Promise<void>,
    onInstagramPublished?: (mediaId: string) => Promise<void>,
  ): Promise<{ publishedId: string; containerId: string }> {
    const { accountId, accessToken: token, host } = await this.instagramCredentials();
    if (item.containerId) {
      await this.waitUntilReady(item.containerId, token, host);
      await onInstagramPublishAttempt?.();
      const publishedExisting = await graphPost(
        `${accountId}/media_publish`,
        {
          creation_id: item.containerId,
          access_token: token,
        },
        host,
      );
      if (
        publishedExisting.id === undefined ||
        publishedExisting.id === null ||
        String(publishedExisting.id).trim() === ""
      ) {
        throw new Error("Meta Graph API respondió sin el ID de la publicación de Instagram");
      }
      const publishedId = String(publishedExisting.id);
      await onInstagramPublished?.(publishedId);
      return {
        publishedId,
        containerId: item.containerId,
      };
    }
    const assets = item.assets;
    if (!assets.length) throw new InstagramMediaValidationError("Instagram requiere al menos un medio con URL pública");
    const videos = assets.filter((asset) => asset.mediaType === "video");
    const images = assets.filter((asset) => asset.mediaType !== "video").map((asset) => asset.url);

    let creationId: string;
    if (videos.length) {
      if (assets.length !== 1 || !videos[0]?.url)
        throw new InstagramMediaValidationError("Los Reels y videos requieren un único archivo de video");
      const container = await graphPost(
        `${accountId}/media`,
        {
          media_type: item.type === "story" ? "STORIES" : "REELS",
          video_url: videos[0].url,
          caption: instagramCaption(item),
          access_token: token,
        },
        host,
      );
      creationId = String(container.id);
    } else if (images.length === 1) {
      const container = await graphPost(
        `${accountId}/media`,
        {
          image_url: images[0]!,
          media_type: item.type === "story" ? "STORIES" : "IMAGE",
          caption: instagramCaption(item),
          access_token: token,
        },
        host,
      );
      creationId = String(container.id);
    } else {
      const children: string[] = [];
      for (const image of images.slice(0, 10)) {
        const child = await graphPost(
          `${accountId}/media`,
          {
            image_url: image,
            is_carousel_item: "true",
            access_token: token,
          },
          host,
        );
        children.push(String(child.id));
      }
      const container = await graphPost(
        `${accountId}/media`,
        {
          media_type: "CAROUSEL",
          children: children.join(","),
          caption: instagramCaption(item),
          access_token: token,
        },
        host,
      );
      creationId = String(container.id);
    }

    if (onContainerCreated) await onContainerCreated(creationId);
    await this.waitUntilReady(creationId, token, host);
    await onInstagramPublishAttempt?.();
    const published = await graphPost(
      `${accountId}/media_publish`,
      {
        creation_id: creationId,
        access_token: token,
      },
      host,
    );
    if (published.id === undefined || published.id === null || String(published.id).trim() === "") {
      throw new Error("Meta Graph API respondió sin el ID de la publicación de Instagram");
    }
    const publishedId = String(published.id);
    await onInstagramPublished?.(publishedId);
    return { publishedId, containerId: creationId };
  }

  private async waitUntilReady(containerId: string, token: string, host: GraphHost = "facebook"): Promise<void> {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const state = await graphGet(`${containerId}?fields=status_code`, token, host);
      if (state.status_code === "FINISHED") return;
      if (state.status_code === "ERROR" || state.status_code === "EXPIRED") {
        throw new Error(`El contenedor de Instagram terminó en estado ${state.status_code}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    throw new Error("Instagram no terminó de procesar el contenido dentro del tiempo esperado");
  }

  private async publishFacebook(item: ContentItem): Promise<string> {
    const pageId = requireEnv("META_PAGE_ID");
    const token = requireEnv("META_ACCESS_TOKEN");
    const message = item.facebookCopy || item.summary || item.title;
    const video = item.assets.find((asset) => asset.mediaType === "video");
    if (video) {
      if (item.assets.length !== 1 || !video.url) throw new Error("Facebook permite un único video por publicación");
      const result = await graphPost(`${pageId}/videos`, {
        file_url: video.url,
        description: message,
        title: item.title,
        access_token: token,
      });
      return String(result.id ?? result.post_id);
    }
    const result = item.assets[0]
      ? await graphPost(`${pageId}/photos`, {
          url: item.assets[0].url,
          caption: message,
          access_token: token,
        })
      : await graphPost(`${pageId}/feed`, { message, access_token: token });
    return String(result.post_id ?? result.id);
  }
}
