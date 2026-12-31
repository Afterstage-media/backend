import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHmac } from "node:crypto";
import {
  actorFromJwt,
  actorFromRequest,
  adaptiveLoginCaptchaEnabled,
  authCookieName,
  audit,
  authenticateUser,
  createBrowserSession,
  createDistributedLoginRateLimit,
  configureUserDirectory,
  hashPassword,
  issueAccessToken,
  isLoginCaptchaRequired,
  LoginCaptchaUnavailable,
  loginCaptchaSiteKey,
  listBrowserSessions,
  requireSameOriginForCookieAuth,
  revokeBrowserSession,
  rotateBrowserSession,
  setAuthCookie,
  verifyPassword,
  verifyAdaptiveLoginCaptcha,
  type AuthSession,
  type ActiveUser,
} from "./security.js";

const request = (headers: Record<string, string> = {}) =>
  ({
    get: (name: string) => headers[name.toLowerCase()],
    method: "POST",
    originalUrl: "/api/test",
    ip: "127.0.0.1",
  }) as any;

test("acepta únicamente JWT firmados y revalidados contra Mongo", async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "jwt-test-secret";
  const user: ActiveUser = { id: "admin", roles: ["admin"], permissions: [], active: true };
  configureUserDirectory({ findActiveUser: async (id) => (id === user.id ? user : undefined) });
  const valid = issueAccessToken(user);
  const parsedRequest = request({ authorization: `Bearer ${valid}` });
  assert.deepEqual(await actorFromJwt(valid), { id: "admin", roles: ["admin"], permissions: [] });
  assert.equal(await actorFromJwt(`${valid}broken`), undefined);
  assert.equal(parsedRequest.get("x-api-key"), undefined);
  configureUserDirectory(undefined);
  if (previous === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous;
});

test("acepta la sesión HttpOnly como autenticación del navegador", async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "cookie-test-secret";
  const user: ActiveUser = { id: "editor-cookie", roles: ["editor"], permissions: [], active: true };
  configureUserDirectory({ findActiveUser: async (id) => (id === user.id ? user : undefined) });
  const token = issueAccessToken(user);
  let setCookie = "";
  setAuthCookie({ setHeader: (_name: string, value: string) => (setCookie = value) } as any, token);
  assert.match(setCookie, new RegExp(`${authCookieName}=`));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(";")[0]!;
  assert.deepEqual(await actorFromRequest(request({ cookie })), {
    id: user.id,
    roles: ["editor"],
    permissions: [],
  });
  configureUserDirectory(undefined);
  if (previous === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous;
});

test("escribe auditoría estructurada con actor y metadata", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-audit-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = directory;
  const req = request({ authorization: "Bearer none" });
  (req as any).actor = { id: "tester", roles: ["admin"], permissions: [] };
  await audit(req, "test_action", { id: "123" });
  const line = JSON.parse((await readFile(path.join(directory, "audit.jsonl"), "utf8")).trim());
  assert.equal(line.action, "test_action");
  assert.deepEqual(line.actor, { id: "tester", roles: ["admin"], permissions: [] });
  assert.equal(line.metadata.id, "123");
  if (previous === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previous;
});

test("verifica firma, expiración y usuario activo en Mongo antes de aceptar JWT", async () => {
  const previous = {
    secret: process.env.JWT_SECRET,
    issuer: process.env.JWT_ISSUER,
    audience: process.env.JWT_AUDIENCE,
  };
  process.env.JWT_SECRET = "jwt-test-secret";
  process.env.JWT_ISSUER = "afterstage";
  process.env.JWT_AUDIENCE = "afterstage-web";
  configureUserDirectory({
    findActiveUser: async (id) =>
      id === "user-1" ? { id, roles: ["editor"], permissions: [], active: true } : undefined,
  });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    sub: "user-1",
    roles: ["editor"],
    permissions: [],
    iss: "afterstage",
    aud: "afterstage-web",
    jti: "test-session-id",
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const sign = (body: string, secret = process.env.JWT_SECRET!) =>
    createHmac("sha256", secret).update(body).digest("base64url");
  const valid = `${header}.${payload}.${sign(`${header}.${payload}`)}`;
  assert.deepEqual(await actorFromJwt(valid), { id: "user-1", roles: ["editor"], permissions: [] });
  assert.equal(await actorFromJwt(`${header}.${payload}.${sign(`${header}.${payload}`, "wrong")}`), undefined);
  const expiredPayload = encode({
    sub: "user-1",
    roles: ["editor"],
    permissions: [],
    iss: "afterstage",
    aud: "afterstage-web",
    jti: "expired-session-id",
    exp: Math.floor(Date.now() / 1000) - 60,
  });
  assert.equal(await actorFromJwt(`${header}.${expiredPayload}.${sign(`${header}.${expiredPayload}`)}`), undefined);
  configureUserDirectory(undefined);
  if (previous.secret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous.secret;
  if (previous.issuer === undefined) delete process.env.JWT_ISSUER;
  else process.env.JWT_ISSUER = previous.issuer;
  if (previous.audience === undefined) delete process.env.JWT_AUDIENCE;
  else process.env.JWT_AUDIENCE = previous.audience;
});

test("rota JWT web con kid allowlisted y verifica sólo tokens legacy dentro de la ventana", async (context) => {
  const keys = [
    "JWT_SECRET",
    "JWT_SIGNING_KEY",
    "JWT_SIGNING_KID",
    "JWT_KEY_ROTATION_ENABLED",
    "JWT_KEY_ROTATION_ACTIVATED_AT",
    "JWT_LEGACY_VERIFY_UNTIL",
    "JWT_ISSUER",
    "JWT_AUDIENCE",
    "NODE_ENV",
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  context.after(() => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    configureUserDirectory(undefined);
  });
  const activatedAt = Date.now() - 30_000;
  process.env.JWT_SECRET = "legacy-jwt-web-key-fixture-which-is-long-enough";
  process.env.JWT_SIGNING_KEY = "separate-current-jwt-web-key-fixture-32bytes-minimum";
  process.env.JWT_SIGNING_KID = "web-key-2026-12";
  process.env.JWT_KEY_ROTATION_ENABLED = "true";
  process.env.JWT_KEY_ROTATION_ACTIVATED_AT = new Date(activatedAt).toISOString();
  process.env.JWT_LEGACY_VERIFY_UNTIL = new Date(activatedAt + 900_000).toISOString();
  process.env.JWT_ISSUER = "afterstage";
  process.env.JWT_AUDIENCE = "afterstage-web";
  process.env.NODE_ENV = "test";
  const user: ActiveUser = { id: "rotation-user", roles: ["editor"], permissions: [], active: true };
  configureUserDirectory({ findActiveUser: async (id) => (id === user.id ? user : undefined) });
  const rotated = issueAccessToken(user);
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  assert.equal(decode(rotated.split(".")[0]!).kid, "web-key-2026-12");
  assert.ok(await actorFromJwt(rotated));

  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signToken = (header: Record<string, unknown>, claims: Record<string, unknown>, key: string) => {
    const headerPart = encode(header);
    const payloadPart = encode(claims);
    const sig = createHmac("sha256", key).update(`${headerPart}.${payloadPart}`).digest("base64url");
    return `${headerPart}.${payloadPart}.${sig}`;
  };
  const legacy = signToken(
    { alg: "HS256", typ: "JWT" },
    {
      sub: user.id,
      iss: "afterstage",
      aud: "afterstage-web",
      jti: "legacy-session-fixture",
      iat: Math.floor((activatedAt - 5_000) / 1000),
      exp: Math.floor((activatedAt + 600_000) / 1000),
    },
    process.env.JWT_SECRET,
  );
  assert.ok(await actorFromJwt(legacy));
  assert.equal(
    await actorFromJwt(
      signToken(
        { alg: "HS256", typ: "JWT", kid: "unknown-key" },
        {
          sub: user.id,
          iss: "afterstage",
          aud: "afterstage-web",
          jti: "unknown-kid",
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        process.env.JWT_SIGNING_KEY,
      ),
    ),
    undefined,
  );
  assert.equal(
    await actorFromJwt(
      signToken(
        { alg: "HS384", typ: "JWT", kid: process.env.JWT_SIGNING_KID },
        {
          sub: user.id,
          iss: "afterstage",
          aud: "afterstage-web",
          jti: "wrong-algorithm",
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        process.env.JWT_SIGNING_KEY,
      ),
    ),
    undefined,
  );
  assert.equal(
    await actorFromJwt(
      signToken(
        { alg: "HS256", typ: "JWT", kid: process.env.JWT_SIGNING_KID },
        {
          sub: user.id,
          iss: "other-issuer",
          aud: "afterstage-web",
          jti: "wrong-issuer",
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        process.env.JWT_SIGNING_KEY,
      ),
    ),
    undefined,
  );
  assert.equal(
    await actorFromJwt(
      signToken(
        { alg: "HS256", typ: "JWT", kid: process.env.JWT_SIGNING_KID },
        {
          sub: user.id,
          iss: "afterstage",
          aud: ["afterstage-web", "oauth-resource"],
          jti: "wrong-audience",
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        process.env.JWT_SIGNING_KEY,
      ),
    ),
    undefined,
  );
  const notLegacy = signToken(
    { alg: "HS256", typ: "JWT" },
    {
      sub: user.id,
      iss: "afterstage",
      aud: "afterstage-web",
      jti: "issued-after-rotation-start",
      iat: Math.floor((activatedAt + 1000) / 1000),
      exp: Math.floor((activatedAt + 600_000) / 1000),
    },
    process.env.JWT_SECRET,
  );
  assert.equal(await actorFromJwt(notLegacy), undefined);
  process.env.JWT_LEGACY_VERIFY_UNTIL = new Date(Date.now() - 1000).toISOString();
  assert.equal(await actorFromJwt(legacy), undefined);
  process.env.JWT_SIGNING_KEY = process.env.JWT_SECRET;
  assert.throws(() => issueAccessToken(user), /rotación JWT/);
  process.env.JWT_SIGNING_KEY = "another-separate-current-jwt-web-key-fixture";
  const futureActivation = Date.now() + 60_000;
  process.env.JWT_KEY_ROTATION_ACTIVATED_AT = new Date(futureActivation).toISOString();
  process.env.JWT_LEGACY_VERIFY_UNTIL = new Date(futureActivation + 900_000).toISOString();
  assert.throws(() => issueAccessToken(user), /rotación JWT/);
});

test("autentica contraseñas con scrypt y emite JWT de corta duración", async () => {
  const previous = {
    secret: process.env.JWT_SECRET,
    issuer: process.env.JWT_ISSUER,
  };
  process.env.JWT_SECRET = "login-test-secret";
  process.env.JWT_ISSUER = "afterstage";
  const passwordHash = await hashPassword("una-clave-segura-123");
  assert.equal(await verifyPassword("una-clave-segura-123", passwordHash), true);
  assert.equal(await verifyPassword("otra-clave-123", passwordHash), false);
  configureUserDirectory({
    findActiveUser: async (id) =>
      id === "login-user" ? { id, roles: ["editor"], permissions: [], active: true } : undefined,
    findByIdentifier: async (identifier) =>
      identifier === "redaccion"
        ? { id: "login-user", roles: ["editor"], permissions: [], active: true, passwordHash }
        : undefined,
  });
  const user = await authenticateUser("redaccion", "una-clave-segura-123");
  assert.deepEqual(user, { id: "login-user", roles: ["editor"], permissions: [], active: true });
  const token = issueAccessToken(user);
  assert.deepEqual(await actorFromJwt(token), { id: "login-user", roles: ["editor"], permissions: [] });
  configureUserDirectory(undefined);
  if (previous.secret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous.secret;
  if (previous.issuer === undefined) delete process.env.JWT_ISSUER;
  else process.env.JWT_ISSUER = previous.issuer;
});

test("emite y revalida múltiples roles y permisos contra el directorio", async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "multi-role-secret";
  const user: ActiveUser = {
    id: "social-editor",
    roles: ["editor", "social"],
    permissions: ["instagram:metrics", "instagram:publish"],
    active: true,
  };
  configureUserDirectory({ findActiveUser: async () => user });
  const token = issueAccessToken(user);
  assert.deepEqual(await actorFromJwt(token), {
    id: user.id,
    roles: [...user.roles!],
    permissions: [...user.permissions!],
  });
  configureUserDirectory({ findActiveUser: async () => ({ ...user, permissions: ["instagram:metrics"] }) });
  assert.deepEqual(await actorFromJwt(token), {
    id: user.id,
    roles: [...user.roles!],
    permissions: ["instagram:metrics"],
  });
  configureUserDirectory(undefined);
  if (previous === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous;
});

test("toma roles, permisos y membresía de la base; refresh opaco rota y revoca sesiones", async () => {
  const previous = { secret: process.env.JWT_SECRET, environment: process.env.NODE_ENV };
  process.env.JWT_SECRET = "session-test-secret";
  process.env.NODE_ENV = "test";
  let currentUser: ActiveUser = {
    id: "session-user",
    roles: ["editor"],
    permissions: [],
    active: true,
    sessionVersion: 0,
  };
  const sessions = new Map<string, AuthSession>();
  const users = {
    findActiveUser: async (id: string) => (id === currentUser.id ? currentUser : undefined),
    createAuthSession: async (session: AuthSession) => {
      sessions.set(session.id, session);
    },
    getAuthSession: async (id: string) => {
      const session = sessions.get(id);
      return session && !session.revokedAt && new Date(session.expiresAt).getTime() > Date.now() ? session : undefined;
    },
    rotateAuthSession: async (oldHash: string, nextHash: string, now: Date, graceMs: number) => {
      const active = [...sessions.values()].find(
        (session) => session.refreshTokenHash === oldHash && !session.revokedAt && new Date(session.expiresAt) > now,
      );
      if (active) {
        const rotated: AuthSession = {
          ...active,
          usedRefreshTokenHashes: [...active.usedRefreshTokenHashes, oldHash],
          refreshTokenHash: nextHash,
          lastRefreshedAt: now.toISOString(),
          rotatedAt: now.toISOString(),
        };
        sessions.set(active.id, rotated);
        return { status: "rotated" as const, session: rotated };
      }
      const replayed = [...sessions.values()].find(
        (session) => session.usedRefreshTokenHashes.includes(oldHash) && !session.revokedAt,
      );
      if (!replayed) return { status: "invalid" as const };
      if (replayed.rotatedAt && now.getTime() - new Date(replayed.rotatedAt).getTime() <= graceMs)
        return { status: "recent-replay" as const, session: replayed };
      const revoked = { ...replayed, revokedAt: now.toISOString() };
      sessions.set(replayed.id, revoked);
      return { status: "replayed" as const, session: revoked };
    },
    revokeAuthSession: async (userId: string, id: string, now: Date) => {
      const session = sessions.get(id);
      if (!session || session.userId !== userId || session.revokedAt) return false;
      sessions.set(id, { ...session, revokedAt: now.toISOString() });
      return true;
    },
    listAuthSessions: async (userId: string, now: Date) =>
      [...sessions.values()].filter(
        (session) => session.userId === userId && !session.revokedAt && new Date(session.expiresAt) > now,
      ),
  };
  configureUserDirectory(users);
  const created = await createBrowserSession(currentUser, "Mozilla/5.0 Chrome/140.0 (Windows NT 10.0)");
  const payload = JSON.parse(Buffer.from(created.accessToken.split(".")[1]!, "base64url").toString("utf8"));
  assert.equal(payload.sid, created.session.id);
  assert.equal("roles" in payload, false);
  assert.equal("permissions" in payload, false);
  assert.deepEqual(await actorFromJwt(created.accessToken), {
    id: currentUser.id,
    roles: ["editor"],
    permissions: [],
    sessionId: created.session.id,
  });
  currentUser = { ...currentUser, roles: ["admin"], permissions: ["instagram:publish"] };
  assert.deepEqual(await actorFromJwt(created.accessToken), {
    id: currentUser.id,
    roles: ["admin"],
    permissions: ["instagram:publish"],
    sessionId: created.session.id,
  });
  const visible = await listBrowserSessions(currentUser.id);
  assert.equal(visible.length, 1);
  assert.equal(visible[0]?.deviceLabel, "Chrome · Windows");

  const [first, concurrent] = await Promise.all([
    rotateBrowserSession(created.refreshToken),
    rotateBrowserSession(created.refreshToken),
  ]);
  assert.equal(first.status, "rotated");
  assert.notEqual(first.refreshToken, created.refreshToken);
  assert.equal(concurrent.status, "recent-replay");
  assert.deepEqual(await actorFromJwt(first.accessToken!), {
    id: currentUser.id,
    roles: ["admin"],
    permissions: ["instagram:publish"],
    sessionId: created.session.id,
  });

  const active = sessions.get(created.session.id)!;
  sessions.set(active.id, { ...active, rotatedAt: new Date(Date.now() - 20_000).toISOString() });
  assert.equal((await rotateBrowserSession(created.refreshToken)).status, "replayed");
  assert.equal(await actorFromJwt(first.accessToken!), undefined);

  currentUser = { ...currentUser, active: false };
  const other = await createBrowserSession({ ...currentUser, active: true }, "Firefox/140.0 (Linux)");
  assert.equal(await revokeBrowserSession(currentUser.id, other.session.id), true);
  assert.equal(await actorFromJwt(other.accessToken), undefined);
  configureUserDirectory(undefined);
  if (previous.secret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous.secret;
  if (previous.environment === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previous.environment;
});

test("aplica Origin exacto y límites de acceso compartidos entre instancias", async () => {
  process.env.JWT_SECRET = "rate-limit-test-secret";
  const originMiddleware = requireSameOriginForCookieAuth(["https://afterstage.ar"]);
  const denied = {
    code: 0,
    body: undefined as unknown,
    status(code: number) {
      this.code = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
    },
  };
  let passed = false;
  originMiddleware(
    {
      method: "POST",
      path: "/api/auth/login",
      protocol: "https",
      get: (name: string) => (name === "origin" ? "https://attacker.example" : "afterstage.ar"),
    } as any,
    denied as any,
    () => {
      passed = true;
    },
  );
  assert.equal(denied.code, 403);
  assert.equal(passed, false);

  const counts = new Map<string, { count: number; resetAt: number }>();
  const buckets = new Set<string>();
  const store = {
    findActiveUser: async () => undefined,
    consumeRateLimit: async (bucket: string, limit: number, windowMs: number, now: Date) => {
      buckets.add(bucket);
      const resetAt = Math.floor(now.getTime() / windowMs) * windowMs + windowMs;
      const value = counts.get(bucket);
      const next =
        !value || value.resetAt <= now.getTime() ? { count: 1, resetAt } : { ...value, count: value.count + 1 };
      counts.set(bucket, next);
      return {
        allowed: next.count <= limit,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now.getTime()) / 1000)),
        remaining: Math.max(0, limit - next.count),
      };
    },
  };
  const firstInstance = createDistributedLoginRateLimit(store);
  const secondInstance = createDistributedLoginRateLimit(store);
  const call = async (middleware: ReturnType<typeof createDistributedLoginRateLimit>) => {
    const response = {
      code: 200,
      headers: {} as Record<string, unknown>,
      body: undefined as unknown,
      setHeader(name: string, value: unknown) {
        this.headers[name] = value;
      },
      status(code: number) {
        this.code = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
      },
    };
    await middleware(
      { ip: "192.0.2.9", body: { identifier: "persona@example.com" } } as any,
      response as any,
      () => undefined,
    );
    return response.code;
  };
  const outcomes = await Promise.all(
    Array.from({ length: 11 }, (_, index) => call(index % 2 ? firstInstance : secondInstance)),
  );
  assert.equal(outcomes.filter((status) => status === 200).length, 10);
  assert.equal(outcomes.filter((status) => status === 429).length, 1);
  assert.equal(
    [...buckets].some((bucket) => bucket.includes("persona@example.com")),
    false,
  );
});

test("activa Turnstile sólo al umbral configurable y valida hostname/acción en servidor", async (context) => {
  const keys = [
    "JWT_SECRET",
    "AUTH_CAPTCHA_ENABLED",
    "AUTH_CAPTCHA_AFTER_ATTEMPTS",
    "TURNSTILE_SITE_KEY",
    "TURNSTILE_SECRET_KEY",
    "PUBLIC_BASE_URL",
    "NODE_ENV",
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  context.after(() => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.JWT_SECRET = "adaptive-captcha-rate-key-fixture";
  process.env.AUTH_CAPTCHA_ENABLED = "true";
  process.env.AUTH_CAPTCHA_AFTER_ATTEMPTS = "3";
  process.env.TURNSTILE_SITE_KEY = "synthetic-public-site-key";
  process.env.TURNSTILE_SECRET_KEY = "synthetic-private-turnstile-secret";
  process.env.PUBLIC_BASE_URL = "https://afterstage.ar";
  process.env.NODE_ENV = "test";

  const counts = new Map<string, number>();
  const store = {
    findActiveUser: async () => undefined,
    consumeRateLimit: async (bucket: string, limit: number) => {
      const count = (counts.get(bucket) ?? 0) + 1;
      counts.set(bucket, count);
      return { allowed: count <= limit, retryAfterSeconds: 60, remaining: Math.max(0, limit - count) };
    },
  };
  const limiter = createDistributedLoginRateLimit(store);
  const invoke = async () => {
    const req = { ip: "192.0.2.4", body: { identifier: "synthetic@example.test" } } as any;
    let proceeded = false;
    await limiter(
      req,
      {
        setHeader() {},
        status() {
          return this;
        },
        json() {},
      } as any,
      () => {
        proceeded = true;
      },
    );
    assert.equal(proceeded, true);
    return isLoginCaptchaRequired(req);
  };
  assert.equal(adaptiveLoginCaptchaEnabled(), true);
  assert.equal(await invoke(), false);
  assert.equal(await invoke(), false);
  assert.equal(await invoke(), true);
  assert.equal(loginCaptchaSiteKey(), "synthetic-public-site-key");

  let sentBody = "";
  const provider: typeof fetch = async (input, init) => {
    assert.equal(String(input), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    sentBody = String(init?.body);
    return new Response(JSON.stringify({ success: true, hostname: "afterstage.ar", action: "login" }), { status: 200 });
  };
  assert.equal(await verifyAdaptiveLoginCaptcha("synthetic-challenge-token", "192.0.2.4", provider), true);
  assert.equal(new URLSearchParams(sentBody).get("secret"), process.env.TURNSTILE_SECRET_KEY);
  assert.equal(new URLSearchParams(sentBody).get("response"), "synthetic-challenge-token");
  const wrongHostname: typeof fetch = async () =>
    new Response(JSON.stringify({ success: true, hostname: "attacker.example", action: "login" }), { status: 200 });
  assert.equal(await verifyAdaptiveLoginCaptcha("synthetic-token", undefined, wrongHostname), false);
  const wrongAction: typeof fetch = async () =>
    new Response(JSON.stringify({ success: true, hostname: "afterstage.ar", action: "register" }), { status: 200 });
  assert.equal(await verifyAdaptiveLoginCaptcha("synthetic-token", undefined, wrongAction), false);
  await assert.rejects(
    () =>
      verifyAdaptiveLoginCaptcha("synthetic-token", undefined, async () => {
        throw new Error("offline");
      }),
    LoginCaptchaUnavailable,
  );
  delete process.env.TURNSTILE_SECRET_KEY;
  assert.throws(() => loginCaptchaSiteKey(), LoginCaptchaUnavailable);
});
