import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import {
  constants,
  createHash,
  createHmac,
  generateKeyPairSync,
  privateDecrypt,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { log } from "./logger.js";

export type Role = "admin" | "editor" | "press" | "directory" | "community" | "auditor" | "social";
export const permissionNames = [
  "instagram:read",
  "instagram:metrics",
  "instagram:publish",
  "instagram:delete",
] as const;
export type Permission = (typeof permissionNames)[number];
export type Actor = { id: string; roles: Role[]; permissions: Permission[]; sessionId?: string };

export type AuthSession = {
  id: string;
  userId: string;
  workspace: string;
  sessionVersion: number;
  createdAt: string;
  lastRefreshedAt: string;
  expiresAt: string;
  refreshTokenHash: string;
  usedRefreshTokenHashes: string[];
  rotatedAt?: string;
  revokedAt?: string;
  deviceLabel?: string;
};

export type RefreshRotationResult =
  | { status: "rotated"; session: AuthSession }
  | { status: "recent-replay"; session: AuthSession }
  | { status: "replayed"; session: AuthSession }
  | { status: "invalid" };

export type ActiveUser = {
  id: string;
  roles: Role[];
  permissions: Permission[];
  active?: boolean;
  email?: string;
  sessionVersion?: number;
  workspaceAccess?: Record<string, { roles: Role[]; permissions: Permission[]; active?: boolean }>;
};
// Each deployment serves one workspace and its own database.
export const workspaceId = (): string => process.env.AFTERSTAGE_WORKSPACE_ID || "afterstage";

export const userForWorkspace = (user: ActiveUser | undefined, workspace = workspaceId()): ActiveUser | undefined => {
  if (!user || user.active === false) return undefined;
  if (user.workspaceAccess !== undefined) {
    if (!user.workspaceAccess || !Object.hasOwn(user.workspaceAccess, workspace)) return undefined;
    const access = user.workspaceAccess[workspace];
    if (!access || access.active === false || !Array.isArray(access.roles) || !Array.isArray(access.permissions))
      return undefined;
    return { ...user, roles: access.roles, permissions: access.permissions };
  }
  return workspace === "afterstage" ? user : undefined;
};

export type ManagedUser = ActiveUser & {
  username?: string;
  email?: string;
  createdAt?: string;
  updatedAt?: string;
  lastLoginAt?: string;
};
export type ManagedUserInput = {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  roles: Role[];
  permissions: Permission[];
  active: boolean;
};
export type UserDirectory = {
  findActiveUser: (id: string) => Promise<ActiveUser | undefined>;
  findByIdentifier?: (identifier: string) => Promise<(ActiveUser & { passwordHash?: string }) | undefined>;
  createCollaborator?: (email: string, passwordHash: string) => Promise<ActiveUser>;
  createPasswordReset?: (userId: string, tokenHash: string, expiresAt: string) => Promise<void>;
  completePasswordReset?: (tokenHash: string, passwordHash: string) => Promise<boolean>;
  listUsers?: () => Promise<ManagedUser[]>;
  createUser?: (input: ManagedUserInput) => Promise<ManagedUser>;
  updateUser?: (
    id: string,
    patch: Partial<Omit<ManagedUserInput, "id" | "passwordHash">> & { passwordHash?: string },
  ) => Promise<ManagedUser | undefined>;
  isSessionRevoked?: (userId: string, jti: string) => Promise<boolean>;
  revokeSession?: (userId: string, jti: string, expiresAt: Date) => Promise<void>;
  createAuthSession?: (session: AuthSession) => Promise<void>;
  getAuthSession?: (sessionId: string) => Promise<AuthSession | undefined>;
  rotateAuthSession?: (
    refreshTokenHash: string,
    nextRefreshTokenHash: string,
    now: Date,
    replayGraceMs: number,
  ) => Promise<RefreshRotationResult>;
  revokeAuthSession?: (userId: string, sessionId: string, now: Date) => Promise<boolean>;
  listAuthSessions?: (userId: string, now: Date) => Promise<AuthSession[]>;
  consumeRateLimit?: (
    bucket: string,
    limit: number,
    windowMs: number,
    now: Date,
  ) => Promise<{ allowed: boolean; retryAfterSeconds: number; remaining: number }>;
};
const passwordCost = 16384;
const passwordBlockSize = 8;
const passwordParallelization = 1;
const passwordKeyLength = 32;
const derivePassword = (password: string, salt: string, cost: number, blockSize: number, parallelization: number) =>
  new Promise<Buffer>((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      passwordKeyLength,
      { N: cost, r: blockSize, p: parallelization, maxmem: 128 * cost * blockSize + 2 * 1024 * 1024 },
      (error, derived) => (error ? reject(error) : resolve(derived as Buffer)),
    );
  });
let userDirectory: UserDirectory | undefined;
export class SessionVerificationUnavailable extends Error {
  constructor() {
    super("No se pudo verificar la sesión contra el directorio de usuarios");
  }
}

export class LoginCaptchaUnavailable extends Error {
  constructor() {
    super("La protección adaptativa de acceso no está disponible");
  }
}

type LoginRiskRequest = Request & { loginCaptchaRequired?: boolean };

export const adaptiveLoginCaptchaEnabled = (): boolean => process.env.AUTH_CAPTCHA_ENABLED === "true";

export const loginCaptchaSiteKey = (): string | undefined => {
  if (!adaptiveLoginCaptchaEnabled()) return undefined;
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey || !secret) throw new LoginCaptchaUnavailable();
  return siteKey;
};

export const isLoginCaptchaRequired = (request: Request): boolean =>
  adaptiveLoginCaptchaEnabled() && (request as LoginRiskRequest).loginCaptchaRequired === true;

export const verifyAdaptiveLoginCaptcha = async (
  token: string,
  remoteIp?: string,
  request: typeof fetch = fetch,
): Promise<boolean> => {
  const siteKey = loginCaptchaSiteKey();
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey || !secret) throw new LoginCaptchaUnavailable();
  if (!token || token.length > 4096) return false;
  let expectedHostname: string;
  try {
    expectedHostname = new URL(process.env.PUBLIC_BASE_URL ?? "https://afterstage.ar").hostname;
  } catch {
    throw new LoginCaptchaUnavailable();
  }
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp && remoteIp.length < 128) body.set("remoteip", remoteIp);
  try {
    const response = await request("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new LoginCaptchaUnavailable();
    const result = (await response.json()) as { success?: unknown; hostname?: unknown; action?: unknown };
    return result.success === true && result.hostname === expectedHostname && result.action === "login";
  } catch (error) {
    if (error instanceof LoginCaptchaUnavailable) throw error;
    throw new LoginCaptchaUnavailable();
  }
};

const authEncryptionKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const authEncryptionPublicKey = authEncryptionKeys.publicKey.toString("base64url");
const authEncryptionKeyId = createHash("sha256").update(authEncryptionPublicKey).digest("hex").slice(0, 16);

export const getAuthEncryptionPublicKey = () => ({
  keyId: authEncryptionKeyId,
  publicKey: authEncryptionPublicKey,
});

export const decryptAuthSecret = (ciphertext: string, keyId: string): string => {
  if (keyId !== authEncryptionKeyId) throw new Error("Clave de cifrado inválida");
  const plaintext = privateDecrypt(
    { key: authEncryptionKeys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(ciphertext, "base64url"),
  ).toString("utf8");
  if (!plaintext || plaintext.length > 200) throw new Error("Credencial inválida");
  return plaintext;
};

export const configureUserDirectory = (directory?: UserDirectory) => {
  userDirectory = directory;
};

export const hashPassword = async (password: string): Promise<string> => {
  if (password.length < 12) throw new Error("La contraseña debe tener al menos 12 caracteres");
  const salt = randomBytes(16).toString("base64url");
  const derived = await derivePassword(password, salt, passwordCost, passwordBlockSize, passwordParallelization);
  return `scrypt$${passwordCost}$${passwordBlockSize}$${passwordParallelization}$${salt}$${derived.toString("base64url")}`;
};

export const verifyPassword = async (password: string, encoded: string): Promise<boolean> => {
  const [algorithm, nValue, rValue, pValue, salt, expectedValue] = encoded.split("$");
  if (algorithm !== "scrypt" || !nValue || !rValue || !pValue || !salt || !expectedValue) return false;
  const derived = await derivePassword(password, salt, Number(nValue), Number(rValue), Number(pValue));
  const expected = Buffer.from(expectedValue, "base64url");
  return expected.length === derived.length && timingSafeEqual(expected, derived);
};

const jwtPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const authCookieName = "afterstage_session";
export const refreshCookieName = "afterstage_refresh";
export const authRefreshTtlSeconds = 3 * 24 * 60 * 60;
const authSessionReplayGraceMs = 15_000;

const accessTokenTtlSeconds = (): number => {
  const configuredTtl = Number(process.env.JWT_ACCESS_TTL_SECONDS ?? 900);
  return Number.isFinite(configuredTtl) ? Math.min(900, Math.max(300, configuredTtl)) : 900;
};

type JwtRotationConfig = {
  key: string;
  keyId: string;
  activatedAt: number;
  legacyVerifyUntil: number;
};

const rotationEnabled = (): boolean => process.env.JWT_KEY_ROTATION_ENABLED === "true";

const rotatedJwtConfig = (required: boolean): JwtRotationConfig | undefined => {
  const key = process.env.JWT_SIGNING_KEY;
  const keyId = process.env.JWT_SIGNING_KID;
  const activatedAtText = process.env.JWT_KEY_ROTATION_ACTIVATED_AT;
  const legacyVerifyUntilText = process.env.JWT_LEGACY_VERIFY_UNTIL;
  const present = [key, keyId, activatedAtText, legacyVerifyUntilText].some((value) => Boolean(value));
  if (!present && !required) return undefined;
  const activatedAt = Date.parse(activatedAtText ?? "");
  const legacyVerifyUntil = Date.parse(legacyVerifyUntilText ?? "");
  const oldKey = process.env.JWT_SECRET;
  if (
    !key ||
    Buffer.byteLength(key, "utf8") < 32 ||
    !keyId ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(keyId) ||
    !oldKey ||
    key === oldKey ||
    !Number.isFinite(activatedAt) ||
    !Number.isFinite(legacyVerifyUntil) ||
    activatedAt > Date.now() + 30_000 ||
    legacyVerifyUntil <= activatedAt ||
    legacyVerifyUntil - activatedAt > 900_000
  ) {
    if (required) throw new Error("La rotación JWT no está configurada correctamente");
    return undefined;
  }
  return { key, keyId, activatedAt, legacyVerifyUntil };
};

export const issueAccessToken = (user: ActiveUser, sessionId?: string): string => {
  const legacySecret = process.env.JWT_SECRET;
  if (!legacySecret) throw new Error("JWT_SECRET no está configurado");
  const rotation = rotationEnabled() ? rotatedJwtConfig(true) : undefined;
  const signingKey = rotation?.key ?? legacySecret;
  const now = Math.floor(Date.now() / 1000);
  const ttl = accessTokenTtlSeconds();
  const issuer = process.env.JWT_ISSUER || "afterstage";
  const audience = process.env.JWT_AUDIENCE || "afterstage-web";
  const header = jwtPart({ alg: "HS256", typ: "JWT", ...(rotation ? { kid: rotation.keyId } : {}) });
  const payload = jwtPart({
    sub: user.id,
    sessionVersion: user.sessionVersion ?? 0,
    workspace: workspaceId(),
    jti: randomBytes(24).toString("base64url"),
    ...(sessionId ? { sid: sessionId } : {}),
    iat: now,
    exp: now + ttl,
    iss: issuer,
    aud: audience,
  });
  const signature = createHmac("sha256", signingKey).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
};

export const authenticateUser = async (
  identifier: string,
  password: string,
  directory: UserDirectory | undefined = userDirectory,
): Promise<ActiveUser | undefined> => {
  const found = await directory?.findByIdentifier?.(identifier.trim());
  const user = userForWorkspace(found);

  if (!user || !found?.passwordHash) {
    await derivePassword(
      password,
      "afterstage-login-dummy-salt",
      passwordCost,
      passwordBlockSize,
      passwordParallelization,
    );
    return undefined;
  }
  let valid = false;
  try {
    valid = await verifyPassword(password, found.passwordHash);
  } catch {
    valid = false;
  }
  if (!user || user.active === false || !valid) return undefined;
  return {
    id: user.id,
    roles: user.roles,
    permissions: user.permissions,
    active: user.active,
    ...(typeof user.sessionVersion === "number" ? { sessionVersion: user.sessionVersion } : {}),
    ...(user.email ? { email: user.email } : {}),
  };
};

const decodePart = (value: string): unknown => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

export const actorFromJwt = async (token: string): Promise<Actor | undefined> => {
  const secret = process.env.JWT_SECRET;
  if (!secret) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const header = decodePart(parts[0]!) as { alg?: string; typ?: string; kid?: unknown };
    const claims = decodePart(parts[1]!) as {
      sub?: unknown;
      exp?: unknown;
      nbf?: unknown;
      iss?: unknown;
      aud?: unknown;
      iat?: unknown;
      sessionVersion?: unknown;
      jti?: unknown;
      sid?: unknown;
      workspace?: unknown;
    };
    if (
      header.alg !== "HS256" ||
      header.typ !== "JWT" ||
      (header.kid !== undefined && (typeof header.kid !== "string" || !header.kid)) ||
      typeof claims.sub !== "string" ||
      !claims.sub ||
      typeof claims.jti !== "string" ||
      !claims.jti ||
      (claims.sid !== undefined && (typeof claims.sid !== "string" || !claims.sid))
    )
      return undefined;
    const rotation = rotatedJwtConfig(rotationEnabled());
    let verificationKey = secret;
    if (header.kid !== undefined) {
      if (!rotation || header.kid !== rotation.keyId) return undefined;
      verificationKey = rotation.key;
    } else if (rotationEnabled()) {
      const issuedAt = typeof claims.iat === "number" ? claims.iat * 1000 : Number.NaN;
      const expiresAt = typeof claims.exp === "number" ? claims.exp * 1000 : Number.NaN;
      if (
        !rotation ||
        !Number.isFinite(issuedAt) ||
        !Number.isFinite(expiresAt) ||
        issuedAt > rotation.activatedAt ||
        expiresAt > rotation.activatedAt + 900_000 ||
        Date.now() > rotation.legacyVerifyUntil
      )
        return undefined;
    }
    const expected = createHmac("sha256", verificationKey).update(`${parts[0]}.${parts[1]}`).digest("base64url");
    const received = Buffer.from(parts[2]!, "utf8");
    const calculated = Buffer.from(expected, "utf8");
    if (received.length !== calculated.length || !timingSafeEqual(received, calculated)) return undefined;
    const now = Math.floor(Date.now() / 1000);
    const skew = 30;
    if (
      typeof claims.exp !== "number" ||
      claims.exp <= now - skew ||
      (typeof claims.nbf === "number" && claims.nbf > now + skew)
    )
      return undefined;
    const expectedIssuer = process.env.JWT_ISSUER || "afterstage";
    const expectedAudience = process.env.JWT_AUDIENCE || "afterstage-web";
    if (claims.iss !== expectedIssuer) return undefined;
    if ((claims.workspace ?? "afterstage") !== workspaceId()) return undefined;
    if (claims.aud !== expectedAudience) return undefined;
    let user: ActiveUser | undefined;
    const tokenWorkspace = (claims.workspace ?? "afterstage") as string;
    try {
      user = userForWorkspace(await userDirectory?.findActiveUser(claims.sub));
      if (user) {
        if (claims.sid !== undefined) {
          if (!userDirectory?.getAuthSession && process.env.NODE_ENV === "production")
            throw new SessionVerificationUnavailable();
          const session = userDirectory?.getAuthSession
            ? await userDirectory.getAuthSession(claims.sid as string)
            : process.env.NODE_ENV === "production"
              ? undefined
              : getActiveTransientSession(claims.sid as string);
          if (
            !session ||
            session.userId !== user.id ||
            session.workspace !== tokenWorkspace ||
            session.sessionVersion !== (user.sessionVersion ?? 0)
          )
            return undefined;
        } else if (!userDirectory?.isSessionRevoked && process.env.NODE_ENV === "production") {
          throw new SessionVerificationUnavailable();
        } else if (userDirectory?.isSessionRevoked && (await userDirectory.isSessionRevoked(user.id, claims.jti))) {
          return undefined;
        }
      }
    } catch {
      throw new SessionVerificationUnavailable();
    }
    if (!user || user.active === false) return undefined;
    if ((claims.sessionVersion ?? 0) !== (user.sessionVersion ?? 0)) return undefined;
    return {
      id: user.id,
      roles: user.roles,
      permissions: user.permissions,
      ...(typeof claims.sid === "string" ? { sessionId: claims.sid } : {}),
    };
  } catch (error) {
    if (error instanceof SessionVerificationUnavailable) throw error;
    return undefined;
  }
};

const cookieValue = (request: Request, name: string): string | undefined => {
  const cookies = request.get("cookie")?.split(";") ?? [];
  const entry = cookies.find((item) => item.trim().startsWith(`${name}=`));
  if (!entry) return undefined;
  const value = entry.slice(entry.indexOf("=") + 1).trim();
  return value ? decodeURIComponent(value) : undefined;
};

const tokenFromRequest = (request: Request): string | undefined => {
  const authorization = request.get("authorization");
  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  return bearer ?? cookieValue(request, authCookieName);
};

export const actorFromRequest = async (request: Request): Promise<Actor | undefined> => {
  const token = tokenFromRequest(request);
  return token ? actorFromJwt(token) : undefined;
};

export const correlationIdMiddleware: RequestHandler = (request, response, next) => {
  const received = request.get("x-correlation-id")?.trim();
  const correlationId = received && /^[A-Za-z0-9._:-]{1,128}$/.test(received) ? received : randomUUID();
  (request as Request & { correlationId: string }).correlationId = correlationId;
  response.setHeader("X-Correlation-ID", correlationId);
  next();
};

export const revokeSessionFromRequest = async (request: Request): Promise<void> => {
  const token = tokenFromRequest(request);
  if (!token) return;
  const actor = await actorFromJwt(token);
  if (!actor) return;
  const parts = token.split(".");
  if (parts.length !== 3) return;
  const claims = decodePart(parts[1]!) as { jti?: unknown; exp?: unknown; sid?: unknown };
  if (typeof claims.sid === "string") {
    const revoked = await revokeBrowserSession(actor.id, claims.sid);
    if (!revoked) throw new SessionVerificationUnavailable();
    return;
  }
  if (typeof claims.jti !== "string" || typeof claims.exp !== "number" || !userDirectory?.revokeSession)
    throw new SessionVerificationUnavailable();
  try {
    await userDirectory.revokeSession(actor.id, claims.jti, new Date(claims.exp * 1000));
  } catch {
    throw new SessionVerificationUnavailable();
  }
};

export const getRefreshTokenFromRequest = (request: Request): string | undefined =>
  cookieValue(request, refreshCookieName);

export const setAuthCookie = (response: Response, token: string): void => {
  response.setHeader(
    "Set-Cookie",
    `${authCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${accessTokenTtlSeconds()}`,
  );
};

export const setRefreshCookie = (response: Response, token: string, expiresAt: string): void => {
  const remaining = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  response.append(
    "Set-Cookie",
    `${refreshCookieName}=${encodeURIComponent(token)}; Path=/api/auth/refresh; HttpOnly; Secure; SameSite=Lax; Max-Age=${remaining}`,
  );
};

export const clearAuthCookie = (response: Response): void => {
  response.setHeader("Set-Cookie", `${authCookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
};

export const clearRefreshCookie = (response: Response): void => {
  response.append(
    "Set-Cookie",
    `${refreshCookieName}=; Path=/api/auth/refresh; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  );
};

const refreshTokenHash = (token: string): string => createHash("sha256").update(token).digest("base64url");

const sessionDeviceLabel = (userAgent: string | undefined): string | undefined => {
  if (!userAgent) return undefined;
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "Navegador";
  const platform = /Android/i.test(userAgent)
    ? "Android"
    : /iPhone|iPad/i.test(userAgent)
      ? "iOS"
      : /Windows/i.test(userAgent)
        ? "Windows"
        : /Mac OS/i.test(userAgent)
          ? "macOS"
          : /Linux/i.test(userAgent)
            ? "Linux"
            : "Web";
  return `${browser} · ${platform}`;
};

const transientSessions = new Map<string, AuthSession>();

const getActiveTransientSession = (sessionId: string): AuthSession | undefined => {
  const session = transientSessions.get(sessionId);
  if (!session || session.revokedAt || new Date(session.expiresAt).getTime() <= Date.now()) return undefined;
  return session;
};

const persistSession = async (session: AuthSession): Promise<void> => {
  if (userDirectory?.createAuthSession) {
    await userDirectory.createAuthSession(session);
    return;
  }
  if (process.env.NODE_ENV === "production") throw new SessionVerificationUnavailable();
  transientSessions.set(session.id, session);
};

export const createBrowserSession = async (
  user: ActiveUser,
  userAgent?: string,
): Promise<{ session: AuthSession; accessToken: string; refreshToken: string }> => {
  const now = new Date();
  const refreshToken = randomBytes(32).toString("base64url");
  const session: AuthSession = {
    id: randomUUID(),
    userId: user.id,
    workspace: workspaceId(),
    sessionVersion: user.sessionVersion ?? 0,
    createdAt: now.toISOString(),
    lastRefreshedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + authRefreshTtlSeconds * 1000).toISOString(),
    refreshTokenHash: refreshTokenHash(refreshToken),
    usedRefreshTokenHashes: [],
    ...(userAgent ? { deviceLabel: sessionDeviceLabel(userAgent) } : {}),
  };
  await persistSession(session);
  return { session, accessToken: issueAccessToken(user, session.id), refreshToken };
};

export const rotateBrowserSession = async (
  token: string,
): Promise<{
  status: RefreshRotationResult["status"];
  session?: AuthSession;
  accessToken?: string;
  refreshToken?: string;
}> => {
  const nextRefreshToken = randomBytes(32).toString("base64url");
  const now = new Date();
  let result: RefreshRotationResult;
  if (userDirectory?.rotateAuthSession) {
    result = await userDirectory.rotateAuthSession(
      refreshTokenHash(token),
      refreshTokenHash(nextRefreshToken),
      now,
      authSessionReplayGraceMs,
    );
  } else if (process.env.NODE_ENV === "production") {
    throw new SessionVerificationUnavailable();
  } else {
    const hash = refreshTokenHash(token);
    const session = [...transientSessions.values()].find(
      (candidate) =>
        !candidate.revokedAt &&
        new Date(candidate.expiresAt).getTime() > now.getTime() &&
        candidate.refreshTokenHash === hash,
    );
    if (session) {
      const rotated: AuthSession = {
        ...session,
        usedRefreshTokenHashes: [...session.usedRefreshTokenHashes, session.refreshTokenHash],
        refreshTokenHash: refreshTokenHash(nextRefreshToken),
        lastRefreshedAt: now.toISOString(),
        rotatedAt: now.toISOString(),
      };
      transientSessions.set(rotated.id, rotated);
      result = { status: "rotated", session: rotated };
    } else {
      const replayed = [...transientSessions.values()].find(
        (candidate) =>
          !candidate.revokedAt &&
          new Date(candidate.expiresAt).getTime() > now.getTime() &&
          candidate.usedRefreshTokenHashes.includes(hash),
      );
      if (!replayed) result = { status: "invalid" };
      else if (replayed.rotatedAt && now.getTime() - new Date(replayed.rotatedAt).getTime() <= authSessionReplayGraceMs)
        result = { status: "recent-replay", session: replayed };
      else {
        const revoked = { ...replayed, revokedAt: now.toISOString() };
        transientSessions.set(revoked.id, revoked);
        result = { status: "replayed", session: revoked };
      }
    }
  }
  if (result.status !== "rotated") return result;
  const user = userForWorkspace(await userDirectory?.findActiveUser(result.session.userId));
  if (
    !user ||
    result.session.workspace !== workspaceId() ||
    (user.sessionVersion ?? 0) !== result.session.sessionVersion
  ) {
    await userDirectory?.revokeAuthSession?.(result.session.userId, result.session.id, now);
    transientSessions.delete(result.session.id);
    return { status: "invalid" };
  }
  return {
    status: "rotated",
    session: result.session,
    accessToken: issueAccessToken(user, result.session.id),
    refreshToken: nextRefreshToken,
  };
};

export const revokeBrowserSession = async (userId: string, sessionId: string): Promise<boolean> => {
  const now = new Date();
  if (userDirectory?.revokeAuthSession) return userDirectory.revokeAuthSession(userId, sessionId, now);
  if (process.env.NODE_ENV === "production") throw new SessionVerificationUnavailable();
  const session = transientSessions.get(sessionId);
  if (!session || session.userId !== userId) return false;
  transientSessions.delete(sessionId);
  return true;
};

export const listBrowserSessions = async (userId: string): Promise<AuthSession[]> => {
  const now = new Date();
  if (userDirectory?.listAuthSessions) return userDirectory.listAuthSessions(userId, now);
  if (process.env.NODE_ENV === "production") throw new SessionVerificationUnavailable();
  return [...transientSessions.values()].filter(
    (session) => session.userId === userId && new Date(session.expiresAt).getTime() > now.getTime(),
  );
};

export const createDistributedLoginRateLimit = (users?: UserDirectory): RequestHandler => {
  const local = new RateLimiter(10, 60_000);
  return async (request, response, next) => {
    const store = users?.consumeRateLimit;
    if (!store) {
      if (process.env.NODE_ENV === "production") {
        response.status(503).json({ error: "La protección de acceso no está disponible" });
        return;
      }
      local.middleware(request, response, next);
      return;
    }
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      response.status(503).json({ error: "La protección de acceso no está disponible" });
      return;
    }
    const now = new Date();
    const identifier = String(
      (request.body as { identifier?: unknown; email?: unknown } | undefined)?.identifier ??
        (request.body as { email?: unknown } | undefined)?.email ??
        "",
    )
      .trim()
      .toLowerCase();
    const ip = request.ip ?? "unknown";
    const inputs = [
      { value: `ip:${ip}`, limit: 10, windowMs: 60_000 },
      ...(identifier ? [{ value: `account:${identifier}`, limit: 50, windowMs: 15 * 60_000 }] : []),
    ];
    try {
      const results = await Promise.all(
        inputs.map(({ value, limit, windowMs }) => {
          const bucket = createHmac("sha256", secret)
            .update(`afterstage:login-rate-limit:v1:${value}`)
            .digest("base64url");
          return store.call(users, bucket, limit, windowMs, now);
        }),
      );
      const blocked = results.filter((result) => !result.allowed);
      if (adaptiveLoginCaptchaEnabled()) {
        const configuredThreshold = Number(process.env.AUTH_CAPTCHA_AFTER_ATTEMPTS ?? 5);
        const challengeAfter = Number.isFinite(configuredThreshold)
          ? Math.min(10, Math.max(3, Math.floor(configuredThreshold)))
          : 5;
        (request as LoginRiskRequest).loginCaptchaRequired = results.some(
          (result, index) => inputs[index]!.limit - result.remaining >= challengeAfter,
        );
      }
      response.setHeader("X-RateLimit-Limit", Math.min(...inputs.map((input) => input.limit)));
      response.setHeader("X-RateLimit-Remaining", Math.min(...results.map((result) => result.remaining)));
      if (blocked.length) {
        const retryAfter = Math.max(...blocked.map((result) => result.retryAfterSeconds));
        response.setHeader("Retry-After", retryAfter);
        response.status(429).json({ error: "Demasiados intentos. Volvé a intentar más tarde." });
        return;
      }
      next();
    } catch (error) {
      log("error", "auth_rate_limit_unavailable", {
        correlationId: (request as Request & { correlationId?: string }).correlationId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      response.status(503).json({ error: "La protección de acceso no está disponible" });
    }
  };
};

export const requireSameOriginForCookieAuth = (allowedOrigins: readonly string[]): RequestHandler => {
  const configuredOrigins = new Set(allowedOrigins);
  return (request, response, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      next();
      return;
    }
    const authorization = request.get("authorization");
    if (authorization?.match(/^Bearer\s+\S+$/i)) {
      next();
      return;
    }
    const hasAuthCookie = Boolean(cookieValue(request, authCookieName) || cookieValue(request, refreshCookieName));
    const isAuthEndpoint = request.path.startsWith("/api/auth/");
    if (!hasAuthCookie && !isAuthEndpoint) {
      next();
      return;
    }
    const origin = request.get("origin");
    const requestOrigin = `${request.protocol}://${request.get("host")}`;
    if (origin && (origin === requestOrigin || configuredOrigins.has(origin))) {
      next();
      return;
    }
    response.status(403).json({ error: "Solicitud no válida" });
  };
};

export const hasAnyRole = (actor: Pick<Actor, "roles">, roles: readonly Role[]): boolean =>
  actor.roles.some((role) => roles.includes(role));

export const requireRole =
  (...roles: Role[]): RequestHandler =>
  async (request, response, next) => {
    const actor = await actorFromRequest(request);
    if (!actor) {
      response.status(401).json({ error: "No autorizado" });
      return;
    }
    if (!hasAnyRole(actor, roles)) {
      response.status(403).json({ error: "Permisos insuficientes" });
      return;
    }
    (request as Request & { actor?: Actor }).actor = actor;
    next();
  };

export const hasPermission = (actor: Actor, permission: Permission): boolean =>
  actor.roles.includes("admin") || actor.roles.includes("social") || actor.permissions.includes(permission);

export const requirePermission =
  (...permissions: Permission[]): RequestHandler =>
  async (request, response, next) => {
    const actor = await actorFromRequest(request);
    if (!actor) {
      response.status(401).json({ error: "No autorizado" });
      return;
    }
    if (!permissions.some((permission) => hasPermission(actor, permission))) {
      response.status(403).json({ error: "Permisos insuficientes" });
      return;
    }
    (request as Request & { actor?: Actor }).actor = actor;
    next();
  };

export const audit = async (request: Request, action: string, metadata: Record<string, unknown> = {}) => {
  const file = path.join(process.env.DATA_DIR ?? path.resolve("data"), "audit.jsonl");
  await mkdir(path.dirname(file), { recursive: true });
  const actor = (request as Request & { actor?: Actor }).actor;
  const correlationId = (request as Request & { correlationId?: string }).correlationId;
  const operation = auditQueue.then(async () => {
    const info = await stat(file).catch(() => undefined);
    if (info && info.size > 10 * 1024 * 1024) await rename(file, `${file}.${Date.now()}`).catch(() => undefined);
    await appendFile(
      file,
      `${JSON.stringify({ at: new Date().toISOString(), service: "afterstage-social-manager", correlationId, actor: actor ?? { id: "anonymous", roles: [], permissions: [] }, action, method: request.method, path: request.path, metadata })}\n`,
      "utf8",
    );
  });
  auditQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  await operation;
};
let auditQueue: Promise<void> = Promise.resolve();

export const auditMiddleware: RequestHandler = (request, _response, next) => {
  const response = request.res;
  const original = response?.end;
  if (original) {
    response.end = function (this: typeof response, ...args: Parameters<typeof original>) {
      void audit(request, "http_request", { status: response.statusCode }).catch((error: unknown) => {
        const errorCode =
          error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : undefined;
        const correlationId = (request as Request & { correlationId?: string }).correlationId;
        log("error", "audit_write_failed", {
          correlationId,
          ...(errorCode ? { errorCode } : {}),
        });
      });
      return original.apply(this, args);
    } as typeof original;
  }
  next();
};

export class RateLimiter {
  private readonly hits = new Map<string, { count: number; reset: number }>();
  constructor(
    private readonly limit = Number(process.env.RATE_LIMIT ?? 120),
    private readonly windowMs = 60_000,
  ) {}
  middleware: RequestHandler = (request, response, next) => {
    const key = request.ip ?? "unknown";
    const now = Date.now();
    const current = this.hits.get(key);
    if (this.hits.size > 10_000)
      for (const [storedKey, value] of this.hits) if (value.reset <= now) this.hits.delete(storedKey);
    const item = !current || current.reset <= now ? { count: 0, reset: now + this.windowMs } : current;
    item.count += 1;
    this.hits.set(key, item);
    response.setHeader("X-RateLimit-Limit", this.limit);
    response.setHeader("X-RateLimit-Remaining", Math.max(0, this.limit - item.count));
    if (item.count > this.limit) {
      response.status(429).json({ error: "Demasiadas solicitudes" });
      return;
    }
    next();
  };
}

export const securityHeaders: RequestHandler = (request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  const captchaCsp = adaptiveLoginCaptchaEnabled()
    ? "; script-src 'self' https://challenges.cloudflare.com; frame-src 'self' https://challenges.cloudflare.com"
    : "; script-src 'self'";
  response.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com${captchaCsp}; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
  );
  if (process.env.NODE_ENV === "production" && request.secure)
    response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
};

export const requireSecureTransport: RequestHandler = (request, response, next) => {
  if (process.env.NODE_ENV === "production" && !request.secure) {
    response.status(400).json({ error: "Esta operación requiere una conexión HTTPS" });
    return;
  }
  next();
};
