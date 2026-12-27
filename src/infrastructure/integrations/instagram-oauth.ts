import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const requestedScopes = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
  "instagram_business_content_publish",
  "instagram_business_manage_insights",
];

type OAuthState = {
  actorId: string;
  nonce: string;
  expiresAt: number;
  provider?: "instagram" | "facebook" | "facebook-delete";
  expectedAccountId?: string;
  expectedAccountUsername?: string;
};

export class InstagramOAuthDiagnosticError extends Error {
  constructor(
    readonly stage: "token_exchange" | "permissions" | "facebook_user" | "page_discovery" | "account_match",
    readonly reason: "meta_rejected" | "missing_scopes" | "no_pages" | "account_not_found" | "network_or_response",
  ) {
    super(`Instagram OAuth ${stage}: ${reason}`);
    this.name = "InstagramOAuthDiagnosticError";
  }
}

const requireConfig = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} no está configurada`);
  return value;
};

const publicBase = (): string => (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");

export const instagramRedirectUri = (): string =>
  process.env.META_INSTAGRAM_REDIRECT_URI ?? `${publicBase()}/api/integrations/instagram/callback`;

const stateKey = (): Buffer => {
  const value = requireConfig("META_TOKEN_ENCRYPTION_KEY");
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32) throw new Error("META_TOKEN_ENCRYPTION_KEY debe tener 32 bytes en base64url");
  return key;
};

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

const sign = (value: string): string => createHmac("sha256", stateKey()).update(value).digest("base64url");

export const createInstagramOAuthState = (
  actorId: string,
  provider: "instagram" | "facebook" | "facebook-delete" = "instagram",
  expectedAccountId?: string,
  expectedAccountUsername?: string,
): string => {
  const payload = encode({
    actorId,
    nonce: randomBytes(16).toString("base64url"),
    expiresAt: Date.now() + 10 * 60_000,
    provider,
    ...(expectedAccountId ? { expectedAccountId } : {}),
    ...(expectedAccountUsername ? { expectedAccountUsername } : {}),
  });
  return `${payload}.${sign(payload)}`;
};

export const readInstagramOAuthState = (value: string): OAuthState => {
  const [payload, signature] = value.split(".");
  if (!payload || !signature) throw new Error("Estado OAuth inválido");
  const expected = Buffer.from(sign(payload));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received))
    throw new Error("Estado OAuth inválido");
  const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<OAuthState>;
  if (typeof parsed.actorId !== "string" || typeof parsed.nonce !== "string" || typeof parsed.expiresAt !== "number")
    throw new Error("Estado OAuth inválido");
  if (parsed.expiresAt < Date.now()) throw new Error("La autorización de Instagram expiró");
  return parsed as OAuthState;
};

export const instagramAuthorizationUrl = (actorId: string): string => {
  const url = new URL("https://www.instagram.com/oauth/authorize");
  url.searchParams.set("client_id", requireConfig("META_INSTAGRAM_APP_ID"));
  url.searchParams.set("redirect_uri", instagramRedirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", requestedScopes.join(","));
  url.searchParams.set("state", createInstagramOAuthState(actorId));
  return url.toString();
};

const facebookScopes = [
  "instagram_basic",
  "instagram_content_publish",
  "instagram_manage_comments",
  "instagram_manage_messages",
  "instagram_manage_insights",
  "instagram_manage_engagement",
  "pages_show_list",
  "pages_read_engagement",
  "business_management",
];

// Keep this consent separate and minimal. The two Instagram permissions authorize
// deletion; Page discovery and media ownership preflight require the Page read scopes.
const facebookDeletionScopes = [
  "instagram_basic",
  "instagram_manage_contents",
  "pages_show_list",
  "pages_read_engagement",
];

export const facebookInstagramAuthorizationUrl = (actorId: string): string => {
  const url = new URL(`https://www.facebook.com/${process.env.META_API_VERSION ?? "v24.0"}/dialog/oauth`);
  url.searchParams.set("client_id", requireConfig("META_INSTAGRAM_APP_ID"));
  url.searchParams.set("redirect_uri", instagramRedirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", facebookScopes.join(","));
  url.searchParams.set("state", createInstagramOAuthState(actorId, "facebook"));
  return url.toString();
};

export const facebookInstagramDeletionAuthorizationUrl = (
  actorId: string,
  expectedAccountId: string,
  expectedAccountUsername?: string,
): string => {
  const url = new URL(`https://www.facebook.com/${process.env.META_API_VERSION ?? "v24.0"}/dialog/oauth`);
  url.searchParams.set("client_id", requireConfig("META_INSTAGRAM_APP_ID"));
  url.searchParams.set("redirect_uri", instagramRedirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", facebookDeletionScopes.join(","));
  url.searchParams.set(
    "state",
    createInstagramOAuthState(actorId, "facebook-delete", expectedAccountId, expectedAccountUsername),
  );
  return url.toString();
};

type TokenResponse = { access_token?: string; user_id?: string | number; expires_in?: number; data?: TokenResponse[] };

const parseTokenResponse = (value: TokenResponse): TokenResponse => {
  if (value.access_token) return value;
  if (value.data?.length === 1 && value.data[0]?.access_token) return value.data[0];
  throw new Error("Meta no devolvió un token de Instagram válido");
};

const formPost = async (url: string, fields: Record<string, string>): Promise<TokenResponse> => {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`Meta OAuth token request falló: ${error instanceof Error ? error.message : String(error)}`);
  }
  const rawBody = await response.text();
  let payload: TokenResponse & {
    error?: { message?: string; type?: string; code?: number };
    error_message?: string;
    error_type?: string;
    code?: number;
    fbtrace_id?: string;
  } = {};
  try {
    payload = JSON.parse(rawBody) as typeof payload;
  } catch {
    throw new Error(`Meta devolvió una respuesta inválida (${response.status})`);
  }
  const metaMessage = payload.error?.message ?? payload.error_message;
  const metaType = payload.error?.type ?? payload.error_type;
  const metaCode = payload.error?.code ?? payload.code;
  if (!response.ok || payload.error || payload.error_message)
    throw new Error(
      `Meta no aceptó la autorización: ${metaMessage ?? response.status}${
        metaType ? ` (${metaType}${metaCode ? `/${metaCode}` : ""})` : ""
      }`,
    );
  return parseTokenResponse(payload);
};

export const exchangeInstagramCode = async (code: string) => {
  const redirectUri = instagramRedirectUri();
  const clientId = requireConfig("META_INSTAGRAM_APP_ID");
  const shortLived = await formPost("https://api.instagram.com/oauth/access_token", {
    client_id: clientId,
    client_secret: requireConfig("META_INSTAGRAM_APP_SECRET"),
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
    code,
  });
  const longLivedUrl = new URL("https://graph.instagram.com/access_token");
  longLivedUrl.searchParams.set("grant_type", "ig_exchange_token");
  longLivedUrl.searchParams.set("client_secret", requireConfig("META_INSTAGRAM_APP_SECRET"));
  longLivedUrl.searchParams.set("access_token", shortLived.access_token!);
  let longResponse: Response;
  try {
    longResponse = await fetch(longLivedUrl, { signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Error(`Meta token largo falló: ${error instanceof Error ? error.message : String(error)}`);
  }
  const longRawBody = await longResponse.text();
  let longPayload = {} as TokenResponse & {
    error?: { message?: string; type?: string; code?: number };
    error_message?: string;
    error_type?: string;
    code?: number;
    fbtrace_id?: string;
  };
  try {
    longPayload = JSON.parse(longRawBody) as typeof longPayload;
  } catch {
    throw new Error(`Meta devolvió una respuesta inválida para el token largo (${longResponse.status})`);
  }
  if (!longResponse.ok || longPayload.error || !longPayload.access_token)
    throw new Error(
      `Meta no devolvió un token de larga duración: ${longPayload.error?.message ?? longPayload.error_message ?? longResponse.status}`,
    );

  const profileUrl = new URL("https://graph.instagram.com/me");
  profileUrl.searchParams.set("fields", "user_id,username");
  profileUrl.searchParams.set("access_token", longPayload.access_token);
  let profileResponse: Response;
  try {
    profileResponse = await fetch(profileUrl, { signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Error(`Meta perfil falló: ${error instanceof Error ? error.message : String(error)}`);
  }
  const profileRawBody = await profileResponse.text();
  let profile = {} as {
    user_id?: string;
    username?: string;
    error?: { message?: string; type?: string; code?: number };
    error_message?: string;
    error_type?: string;
    code?: number;
    fbtrace_id?: string;
  };
  try {
    profile = JSON.parse(profileRawBody) as typeof profile;
  } catch {
    throw new Error(`Meta devolvió una respuesta inválida del perfil (${profileResponse.status})`);
  }
  if (!profileResponse.ok || profile.error || !profile.user_id)
    throw new Error(
      `Meta no devolvió los datos de la cuenta: ${profile.error?.message ?? profile.error_message ?? profileResponse.status}`,
    );

  return {
    accountId: profile.user_id,
    username: profile.username ?? profile.user_id,
    accessToken: longPayload.access_token,
    expiresAt:
      typeof longPayload.expires_in === "number"
        ? new Date(Date.now() + longPayload.expires_in * 1000).toISOString()
        : null,
    scopes: requestedScopes,
    apiHost: "instagram" as const,
    accessTokenType: "instagram_user" as const,
  };
};

export const exchangeFacebookInstagramCode = async (code: string) => {
  const version = process.env.META_API_VERSION ?? "v24.0";
  const clientId = requireConfig("META_INSTAGRAM_APP_ID");
  const clientSecret = requireConfig("META_INSTAGRAM_APP_SECRET");
  const redirectUri = instagramRedirectUri();
  const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
  for (const [key, value] of Object.entries({
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
  }))
    tokenUrl.searchParams.set(key, value);
  const shortLived = await getMetaJson(tokenUrl);
  if (typeof shortLived.access_token !== "string") throw new Error("Meta no devolvió un token de Facebook válido");

  const longUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
  for (const [key, value] of Object.entries({
    grant_type: "fb_exchange_token",
    client_id: clientId,
    client_secret: clientSecret,
    fb_exchange_token: shortLived.access_token,
  }))
    longUrl.searchParams.set(key, value);
  const longLived = await getMetaJson(longUrl);
  if (typeof longLived.access_token !== "string") throw new Error("Meta no devolvió un token de larga duración");

  const pagesUrl = new URL(`https://graph.facebook.com/${version}/me/accounts`);
  pagesUrl.searchParams.set("fields", "id,name,access_token,instagram_business_account{id,username}");
  pagesUrl.searchParams.set("access_token", longLived.access_token);
  const pagesResult = await getMetaJson(pagesUrl);
  const pages =
    (pagesResult.data as
      | Array<{
          id?: string;
          access_token?: string;
          instagram_business_account?: { id?: string; username?: string };
        }>
      | undefined) ?? [];
  const candidates = pages.filter((page) => page.id && page.access_token && page.instagram_business_account?.id);
  const preferredAccountId = process.env.META_INSTAGRAM_ACCOUNT_ID;
  const selected = preferredAccountId
    ? candidates.find((page) => page.instagram_business_account?.id === preferredAccountId)
    : candidates.length === 1
      ? candidates[0]
      : undefined;
  if (!selected?.instagram_business_account?.id || !selected.access_token) {
    if (candidates.length > 1 && !preferredAccountId)
      throw new Error(
        "Hay varias cuentas profesionales vinculadas. Configurá META_INSTAGRAM_ACCOUNT_ID con el ID de la cuenta Afterstage.",
      );
    throw new Error("No se encontró una cuenta profesional de Instagram vinculada a una página autorizada");
  }
  return {
    accountId: selected.instagram_business_account.id,
    username: selected.instagram_business_account.username ?? selected.instagram_business_account.id,
    accessToken: selected.access_token,
    expiresAt: null,
    scopes: facebookScopes,
    apiHost: "facebook" as const,
    accessTokenType: "facebook_page" as const,
  };
};

/** Consent-only flow for a Facebook User token; the existing Page/Instagram token is left intact. */
export const exchangeFacebookInstagramDeletionCode = async (
  code: string,
  expectedAccountId: string,
  expectedAccountUsername?: string,
) => {
  const version = process.env.META_API_VERSION ?? "v24.0";
  const clientId = requireConfig("META_INSTAGRAM_APP_ID");
  const clientSecret = requireConfig("META_INSTAGRAM_APP_SECRET");
  const redirectUri = instagramRedirectUri();
  const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
  for (const [key, value] of Object.entries({
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
  }))
    tokenUrl.searchParams.set(key, value);
  const shortLived = await getMetaJson(tokenUrl);
  if (typeof shortLived.access_token !== "string") throw new Error("Meta no devolvió un token de usuario de Facebook");

  const longUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
  for (const [key, value] of Object.entries({
    grant_type: "fb_exchange_token",
    client_id: clientId,
    client_secret: clientSecret,
    fb_exchange_token: shortLived.access_token,
  }))
    longUrl.searchParams.set(key, value);
  const longLived = await getMetaJson(longUrl);
  if (typeof longLived.access_token !== "string")
    throw new Error("Meta no devolvió un token de usuario de larga duración");
  const accessToken = longLived.access_token;

  const permissionsUrl = new URL(`https://graph.facebook.com/${version}/me/permissions`);
  permissionsUrl.searchParams.set("access_token", accessToken);
  const permissionsResponse = await getMetaJson(permissionsUrl, "permissions");
  const permissionRows = Array.isArray(permissionsResponse.data)
    ? (permissionsResponse.data as Array<{ permission?: string; status?: string }>)
    : [];
  const grantedScopes = permissionRows
    .filter((entry) => entry.status === "granted")
    .map((entry) => entry.permission ?? "");
  const missing = ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"].filter(
    (scope) => !grantedScopes.includes(scope),
  );
  if (missing.length) throw new InstagramOAuthDiagnosticError("permissions", "missing_scopes");

  const meUrl = new URL(`https://graph.facebook.com/${version}/me`);
  meUrl.searchParams.set("fields", "id");
  meUrl.searchParams.set("access_token", accessToken);
  const me = await getMetaJson(meUrl, "facebook_user");
  if (typeof me.id !== "string" && typeof me.id !== "number")
    throw new Error("Meta no devolvió el usuario de Facebook");

  const pagesUrl = new URL(`https://graph.facebook.com/${version}/me/accounts`);
  pagesUrl.searchParams.set("fields", "id,name,instagram_business_account{id,username}");
  pagesUrl.searchParams.set("access_token", accessToken);
  const pagesResult = await getMetaJson(pagesUrl, "page_discovery");
  const pages = Array.isArray(pagesResult.data)
    ? (pagesResult.data as Array<{
        id?: string;
        name?: string;
        instagram_business_account?: { id?: string; username?: string };
      }>)
    : [];
  const selected = pages.find((page) => {
    const account = page.instagram_business_account;
    if (!account) return false;
    if (account.id === expectedAccountId) return true;
    return Boolean(
      expectedAccountUsername && account.username?.toLowerCase() === expectedAccountUsername.toLowerCase(),
    );
  });
  if (!selected?.instagram_business_account?.id)
    throw new InstagramOAuthDiagnosticError(
      pages.length ? "account_match" : "page_discovery",
      pages.length ? "account_not_found" : "no_pages",
    );
  return {
    // Keep the original Instagram Login identity as the canonical connection key;
    // Facebook Login can return the same account under a different API ID namespace.
    accountId: expectedAccountId,
    providerAccountId: selected.instagram_business_account.id,
    username: selected.instagram_business_account.username ?? selected.instagram_business_account.id,
    facebookUserId: String(me.id),
    accessToken,
    expiresAt:
      typeof longLived.expires_in === "number"
        ? new Date(Date.now() + longLived.expires_in * 1000).toISOString()
        : null,
    scopes: grantedScopes,
  };
};

const getMetaJson = async (
  url: URL,
  stage: InstagramOAuthDiagnosticError["stage"] = "token_exchange",
): Promise<Record<string, unknown>> => {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new InstagramOAuthDiagnosticError(stage, "network_or_response");
  }
  let payload: Record<string, unknown>;
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new InstagramOAuthDiagnosticError(stage, "network_or_response");
  }
  const error = payload.error as { message?: string; code?: number } | undefined;
  if (!response.ok || error) throw new InstagramOAuthDiagnosticError(stage, "meta_rejected");
  return payload;
};
