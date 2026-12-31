import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { constants, publicEncrypt } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createApp, insuranceNotificationText } from "./app.js";
import { ContentManager } from "../../application/content-manager.js";
import { BugReportManager } from "../../application/bug-report-manager.js";
import type { BugReport } from "../../domain/bug-reports/types.js";
import { MetaPublisher } from "../../infrastructure/integrations/meta.js";
import { ContentStore } from "../../infrastructure/persistence/content-store.js";
import { MediaAssetStore } from "../../infrastructure/persistence/media-assets.js";
import { MemorySocialTemplateStore } from "../../infrastructure/persistence/social-templates.js";
import { PressManager } from "../../application/press-manager.js";
import { PressStore } from "../../infrastructure/persistence/press-store.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import { DirectoryStore } from "../../infrastructure/persistence/directory-store.js";
import { createRemoteMcpServer } from "../mcp/remote.js";
import {
  configureUserDirectory,
  getAuthEncryptionPublicKey,
  hashPassword,
  issueAccessToken,
  type ActiveUser,
  type UserDirectory,
} from "./security.js";

const testUsers: Record<string, ActiveUser> = {
  admin: {
    id: "admin",
    roles: ["admin"],
    permissions: ["instagram:read", "instagram:metrics", "instagram:publish"],
    active: true,
  },
  editor: { id: "editor", roles: ["editor"], permissions: [], active: true },
  auditor: { id: "auditor", roles: ["auditor"], permissions: [], active: true },
  social: { id: "social", roles: ["editor", "social"], permissions: ["instagram:metrics"], active: true },
};
process.env.JWT_SECRET = "app-test-secret";
configureUserDirectory({ findActiveUser: async (id) => testUsers[id] });
const testTokens = Object.fromEntries(Object.entries(testUsers).map(([id, user]) => [id, issueAccessToken(user)]));

const withServer = async (
  app: ReturnType<typeof createApp> extends Promise<infer T> ? T : never,
  run: (base: string) => Promise<void>,
) => {
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const value = app.listen(0, () => resolve(value));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No se pudo abrir el servidor de prueba");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

test("arma una solicitud de seguros lista para copiar y pegar por producto", () => {
  const text = insuranceNotificationText({
    name: "Productora Completa",
    organization: "Productora Completa SRL",
    email: "cotizaciones@example.com",
    phone: "",
    coverageType: "Accidentes personales + ART",
    coverageTypes: ["ap", "art"],
    productDetails: {
      eventName: "Festival de prueba",
      eventLocation: "CABA",
      apPeopleCount: 120,
      apInsuredSumLabel: "$10.000.000",
      artEmployer: "Productora Completa SRL",
      artActivity: "Producción de eventos",
      artWorkerCount: 18,
    },
    startsAt: null,
    endsAt: null,
    peopleCount: 120,
    notes: "Consultar cobertura para montaje y show.",
  });
  assert.match(text, /Asunto sugerido: Solicitud de cotización · Accidentes personales \+ ART/);
  assert.match(text, /\[ACCIDENTES PERSONALES\]/);
  assert.match(text, /\[ART\]/);
  assert.doesNotMatch(text, /DNI:/);
});

test("rechaza login y registro sin HTTPS y no acepta contraseñas en claro", async (context) => {
  const previous = { nodeEnv: process.env.NODE_ENV, trustProxy: process.env.TRUST_PROXY };
  process.env.NODE_ENV = "production";
  process.env.TRUST_PROXY = "true";
  context.after(() => {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.trustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous.trustProxy;
  });

  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-secure-auth-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const authUsers: UserDirectory = {
    findActiveUser: async (id) => testUsers[id],
    consumeRateLimit: async (_bucket, limit) => ({ allowed: true, retryAfterSeconds: 1, remaining: limit - 1 }),
  };
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
    undefined,
    authUsers,
  );
  context.after(() => configureUserDirectory({ findActiveUser: async (id) => testUsers[id] }));
  const encryptionKey = getAuthEncryptionPublicKey();
  const passwordCiphertext = publicEncrypt(
    {
      key: Buffer.from(encryptionKey.publicKey, "base64url"),
      format: "der",
      type: "spki",
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from("no-se-envia"),
  ).toString("base64url");
  await withServer(app, async (base) => {
    const httpOrigin = base;
    const httpsOrigin = `https://${new URL(base).host}`;
    for (const route of ["login", "register"]) {
      const insecure = await fetch(`${base}/api/auth/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: httpOrigin },
        body: JSON.stringify({
          identifier: "redaccion",
          email: "redaccion@example.com",
          passwordCiphertext,
          keyId: encryptionKey.keyId,
        }),
      });
      assert.equal(insecure.status, 400);
      assert.match((await insecure.json()).error, /HTTPS/);

      const cleartext = await fetch(`${base}/api/auth/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: httpsOrigin, "X-Forwarded-Proto": "https" },
        body: JSON.stringify({ identifier: "redaccion", email: "redaccion@example.com", password: "no-se-envia" }),
      });
      assert.equal(cleartext.status, 400);

      const encrypted = await fetch(`${base}/api/auth/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: httpsOrigin, "X-Forwarded-Proto": "https" },
        body: JSON.stringify({
          identifier: "redaccion",
          email: "redaccion@example.com",
          passwordCiphertext,
          keyId: encryptionKey.keyId,
        }),
      });
      assert.notEqual(encrypted.status, 400);
    }
  });
});

test("rota sesiones de navegador, valida Origin y revoca el access al cerrar sesión", async (context) => {
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    trustProxy: process.env.TRUST_PROXY,
    secret: process.env.JWT_SECRET,
    uploadDir: process.env.UPLOAD_DIR,
    mediaRoot: process.env.MEDIA_ROOT,
  };
  process.env.NODE_ENV = "production";
  process.env.TRUST_PROXY = "true";
  process.env.JWT_SECRET = "browser-session-integration-test-secret";
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-browser-session-"));
  process.env.UPLOAD_DIR = path.join(directory, "uploads");
  process.env.MEDIA_ROOT = path.join(directory, "media");
  context.after(() => rm(directory, { recursive: true, force: true }));
  context.after(() => {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.trustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous.trustProxy;
    if (previous.secret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous.secret;
    if (previous.uploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = previous.uploadDir;
    if (previous.mediaRoot === undefined) delete process.env.MEDIA_ROOT;
    else process.env.MEDIA_ROOT = previous.mediaRoot;
    configureUserDirectory({ findActiveUser: async (id) => testUsers[id] });
  });

  const passwordHash = await hashPassword("clave-de-prueba-segura-2026");
  const user: ActiveUser = {
    id: "browser-session-user",
    roles: ["editor"],
    permissions: [],
    active: true,
    sessionVersion: 0,
  };
  const sessions = new Map<string, import("./security.js").AuthSession>();
  const users: UserDirectory = {
    findActiveUser: async (id) => (id === user.id ? user : undefined),
    findByIdentifier: async (identifier) =>
      identifier === "sesiones@example.test" ? { ...user, email: identifier, passwordHash } : undefined,
    createAuthSession: async (session) => {
      sessions.set(session.id, session);
    },
    getAuthSession: async (id) => {
      const session = sessions.get(id);
      return session && !session.revokedAt && new Date(session.expiresAt) > new Date() ? session : undefined;
    },
    rotateAuthSession: async (oldHash, nextHash, now, graceMs) => {
      const current = [...sessions.values()].find(
        (session) => session.refreshTokenHash === oldHash && !session.revokedAt && new Date(session.expiresAt) > now,
      );
      if (current) {
        const rotated = {
          ...current,
          usedRefreshTokenHashes: [...current.usedRefreshTokenHashes, oldHash],
          refreshTokenHash: nextHash,
          lastRefreshedAt: now.toISOString(),
          rotatedAt: now.toISOString(),
        };
        sessions.set(current.id, rotated);
        return { status: "rotated", session: rotated };
      }
      const replay = [...sessions.values()].find((session) => session.usedRefreshTokenHashes.includes(oldHash));
      if (!replay || replay.revokedAt) return { status: "invalid" };
      if (replay.rotatedAt && now.getTime() - new Date(replay.rotatedAt).getTime() <= graceMs)
        return { status: "recent-replay", session: replay };
      const revoked = { ...replay, revokedAt: now.toISOString() };
      sessions.set(replay.id, revoked);
      return { status: "replayed", session: revoked };
    },
    revokeAuthSession: async (userId, id, now) => {
      const session = sessions.get(id);
      if (!session || session.userId !== userId || session.revokedAt) return false;
      sessions.set(id, { ...session, revokedAt: now.toISOString() });
      return true;
    },
    listAuthSessions: async (userId, now) =>
      [...sessions.values()].filter(
        (session) => session.userId === userId && !session.revokedAt && new Date(session.expiresAt) > now,
      ),
    consumeRateLimit: async (_bucket, limit) => ({ allowed: true, retryAfterSeconds: 1, remaining: limit - 1 }),
  };
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
    undefined,
    users,
  );
  const encryptionKey = getAuthEncryptionPublicKey();
  const passwordCiphertext = publicEncrypt(
    {
      key: Buffer.from(encryptionKey.publicKey, "base64url"),
      format: "der",
      type: "spki",
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from("clave-de-prueba-segura-2026"),
  ).toString("base64url");
  await withServer(app, async (base) => {
    const origin = `https://${new URL(base).host}`;
    const transport = { Origin: origin, "X-Forwarded-Proto": "https" };
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { ...transport, "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "sesiones@example.test", keyId: encryptionKey.keyId, passwordCiphertext }),
    });
    assert.equal(login.status, 200);
    const loginCookies = login.headers.getSetCookie();
    const accessCookie = loginCookies.find((value) => value.startsWith("afterstage_session="));
    const refreshCookie = loginCookies.find((value) => value.startsWith("afterstage_refresh="));
    assert.ok(accessCookie);
    assert.ok(refreshCookie);
    assert.match(accessCookie, /HttpOnly/);
    assert.match(accessCookie, /Secure/);
    assert.match(accessCookie, /SameSite=Lax/);
    assert.match(refreshCookie, /Path=\/api\/auth\/refresh/);
    const accessPair = accessCookie.split(";")[0]!;
    const refreshPair = refreshCookie.split(";")[0]!;
    const sessionId = JSON.parse(
      await (await fetch(`${base}/api/auth/session`, { headers: { Cookie: accessPair } })).text(),
    ).user.sessionId;
    assert.equal(
      (await (await fetch(`${base}/api/auth/sessions`, { headers: { Cookie: accessPair } })).json()).sessions[0]
        .current,
      true,
    );

    const csrfRejected = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Cookie: `${accessPair}; ${refreshPair}`,
        Origin: "https://attacker.example",
        "X-Forwarded-Proto": "https",
      },
    });
    assert.equal(csrfRejected.status, 403);
    assert.equal(sessions.get(sessionId)?.revokedAt, undefined);

    const refreshed = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { ...transport, Cookie: `${accessPair}; ${refreshPair}` },
    });
    assert.equal(refreshed.status, 200);
    const refreshedCookies = refreshed.headers.getSetCookie();
    const nextAccess = refreshedCookies.find((value) => value.startsWith("afterstage_session="));
    const nextRefresh = refreshedCookies.find((value) => value.startsWith("afterstage_refresh="));
    assert.ok(nextAccess);
    assert.ok(nextRefresh);
    assert.notEqual(nextRefresh.split(";")[0], refreshPair);

    const logout = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { ...transport, Cookie: nextAccess.split(";")[0]! },
    });
    assert.equal(logout.status, 204);
    const afterLogout = await fetch(`${base}/api/auth/me`, { headers: { Cookie: nextAccess.split(";")[0]! } });
    assert.equal(afterLogout.status, 401);
    assert.ok(sessions.get(sessionId)?.revokedAt);
  });
});

test("ofrece recuperación de acceso sin revelar si el email existe", async (context) => {
  const previous = { publicBaseUrl: process.env.PUBLIC_BASE_URL, smtpHost: process.env.SMTP_HOST };
  process.env.PUBLIC_BASE_URL = "https://afterstage.test";
  delete process.env.SMTP_HOST;
  context.after(() => {
    if (previous.publicBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previous.publicBaseUrl;
    if (previous.smtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previous.smtpHost;
    configureUserDirectory({ findActiveUser: async (id) => testUsers[id] });
  });
  const passwordHash = await hashPassword("una-clave-segura-123");
  const user: ActiveUser & { passwordHash: string } = {
    id: "recovery-user",
    email: "persona@example.com",
    roles: ["community"],
    permissions: [],
    active: true,
    passwordHash,
  };
  const users: UserDirectory = {
    findActiveUser: async (id) => (id === user.id ? user : undefined),
    findByIdentifier: async (identifier) => (identifier === user.email ? user : undefined),
    createPasswordReset: async () => undefined,
  };
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-recovery-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
    undefined,
    users,
  );
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/auth/recover`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://afterstage.test",
        "X-Forwarded-Proto": "https",
      },
      body: JSON.stringify({ email: user.email }),
    });
    assert.equal(response.status, 200);
    assert.match((await response.json()).message, /Si la cuenta existe/);
  });
});

test("expone health, readiness y feed editorial público", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-public-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const item = await manager.create({
    title: "Nota pública",
    channels: ["website"],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await manager.store.update(item.id, {
    status: "published",
    publishedAt: new Date().toISOString(),
  });
  delete process.env.MONGODB_URI;
  const app = await createApp(manager, new PressManager(new PressStore(directory)));
  await withServer(app, async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    assert.equal(health.headers.get("Permissions-Policy"), "camera=(), microphone=(), geolocation=(self)");
    const ready = await fetch(`${base}/ready`);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).mongo, false);
    const feed = await fetch(`${base}/api/public/content`);
    assert.equal(feed.status, 200);
    const publicItem = (await feed.json())[0];
    assert.equal(publicItem.title, "Nota pública");
    assert.equal(publicItem.remoteIds, undefined);
    assert.equal(publicItem.lastError, undefined);
    assert.equal(publicItem.attempts, undefined);
    const detail = await fetch(`${base}/api/public/content/${item.slug}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).viewCount, 1);
    const metrics = await fetch(`${base}/api/public/metrics`);
    const metricData = await metrics.json();
    assert.equal(metricData.views, 1);
    assert.equal(metricData.press.coveredEvents, 0);
    assert.equal(metricData.press.coverages, 0);
    const article = await fetch(`${base}/notas/${item.slug}`);
    const articleHtml = await article.text();
    assert.equal(article.status, 200);
    assert.match(articleHtml, /data-share=/);
    assert.match(articleHtml, /data-share-instagram/);
    assert.match(articleHtml, /Compartir nota/);
    assert.match(articleHtml, /Copiar copy para Instagram/);
    assert.match(articleHtml, /share-bar\{align-items:center/);
    assert.match(articleHtml, /src="\/share-ux-final-20261021\.js"/);
    const submission = await fetch(`${base}/api/public/submissions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${testTokens.admin}`,
        "Idempotency-Key": "public-submission-article-test",
      },
      body: JSON.stringify({
        kind: "Una historia",
        title: "Propuesta real",
        description: "Una propuesta editorial suficientemente detallada.",
        contact: "persona@example.com",
      }),
    });
    assert.equal(submission.status, 201);
    assert.equal((await submission.json()).accepted, true);
    assert.equal((await fetch(`${base}/api/public/events`)).status, 200);
    assert.equal((await fetch(`${base}/rss.xml`)).status, 200);
    const sitemap = await fetch(`${base}/sitemap.xml`);
    assert.equal(sitemap.status, 200);
    const sitemapXml = await sitemap.text();
    assert.match(sitemapXml, /<loc>http:\/\/localhost:8787\/como-funciona<\/loc>/);
    assert.match(sitemapXml, /<loc>http:\/\/localhost:8787\/marketplace<\/loc>/);
    assert.match(sitemapXml, /<loc>http:\/\/localhost:8787\/colaborador<\/loc>/);
    for (const protectedRoute of ["/directorio", "/publicar", "/reemplazos"]) {
      assert.doesNotMatch(sitemapXml, new RegExp(`<loc>http:\/\/localhost:8787${protectedRoute}<\\/loc>`));
    }
    assert.equal((await fetch(`${base}/robots.txt`)).status, 200);
  });
});

test("no publica fixtures demo en las superficies públicas", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-demo-filter-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const demo = await manager.create({
    title: "DEMO — Nota de prueba",
    source: "seed-demo",
    tags: ["demo"],
    channels: ["website"],
  });
  await manager.update(demo.id, { status: "review" });
  await manager.update(demo.id, { status: "approved" });
  await manager.store.update(demo.id, { status: "published", publishedAt: new Date().toISOString() });
  const press = new PressManager(new PressStore(directory));
  await press.createEvent({
    name: "DEMO — Evento de prueba",
    genres: ["Rock"],
    notes: "Evento ficticio generado para pruebas.",
    startsAt: "2099-01-01T21:00:00.000Z",
  });
  const app = await createApp(manager, press);
  await withServer(app, async (base) => {
    assert.deepEqual(await (await fetch(`${base}/api/public/content`)).json(), []);
    assert.deepEqual(await (await fetch(`${base}/api/public/events`)).json(), []);
    assert.equal((await fetch(`${base}/api/public/content/${demo.slug}`)).status, 404);
    assert.equal((await fetch(`${base}/notas/${demo.slug}`)).status, 404);
  });
});

test("mantiene visible un evento editorial mientras dura su rango de fechas", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-multiday-public-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const press = new PressManager(new PressStore(directory));
  const event = await press.createEvent({
    name: "Festival en curso",
    genres: ["Rock"],
    startsAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    endsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  const recurringEvent = await press.createEvent({
    name: "Ciclo con fechas sueltas",
    genres: ["Rock"],
    dates: [
      new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
    ],
  });
  const app = await createApp(manager, press, { list: async () => [] });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/public/events`);
    assert.equal(response.status, 200);
    const events = await response.json();
    assert.equal(
      events.some((item: { id: string }) => item.id === event.id),
      true,
    );
    assert.equal(
      events.some((item: { id: string }) => item.id === recurringEvent.id),
      true,
    );
  });
});

test("conserva eventos date-only hasta su día civil y excluye eventos vencidos", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-civil-event-ends-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const press = new PressManager(new PressStore(directory));
  const manager = new ContentManager(new ContentStore(directory));
  const today = new Date();
  const civilDay = today.toISOString().slice(0, 10);
  const previousDay = new Date(today.getTime() - 48 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const civil = await press.createEvent({
    name: "Fecha civil",
    genres: ["Rock"],
    dates: [`${civilDay}T00:00:00.000Z`],
    datePrecision: "civil",
  });
  const timed = await press.createEvent({
    name: "Evento con hora",
    genres: ["Rock"],
    startsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  const old = await press.createEvent({
    name: "Evento vencido",
    genres: ["Rock"],
    startsAt: `${previousDay}T00:00:00.000Z`,
  });
  const app = await createApp(manager, press, { list: async () => [] });
  await withServer(app, async (base) => {
    const ids = (await (await fetch(`${base}/api/public/events`)).json()).map((event: { id: string }) => event.id);
    assert.equal(ids.includes(civil.id), true);
    assert.equal(ids.includes(timed.id), true);
    assert.equal(ids.includes(old.id), false);
  });
});

test("combina eventos editoriales con fuentes RSS externas", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-events-feed-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const press = new PressManager(new PressStore(directory));
  const eventsFeed = {
    list: async () => [
      {
        id: "rss-1",
        name: "Fecha RSS",
        artist: "Banda",
        venue: "Sala",
        city: "CABA",
        startsAt: "2099-01-01T21:00:00.000Z",
        status: "planned" as const,
        organizerContactId: null,
        url: "https://example.com/evento",
        notes: "",
        source: "https://example.com/feed.xml",
      },
    ],
  };
  const app = await createApp(manager, press, eventsFeed);
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/public/events?limit=1`);
    assert.equal(response.status, 200);
    assert.equal((await response.json())[0].name, "Fecha RSS");
  });
});

test("expone la selección semanal estructurada por HTTP sin modificar la agenda", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-weekly-agenda-"));
  const originalDomains = process.env.AGENDA_VERIFIED_SOURCE_DOMAINS;
  const originalZones = process.env.AGENDA_ZONES_JSON;
  process.env.AGENDA_VERIFIED_SOURCE_DOMAINS = "tickets.example.test=ticketing";
  process.env.AGENDA_ZONES_JSON = JSON.stringify({
    "Zona Norte": { cities: ["Ciudad Sintética"], latitude: -34.5, longitude: -58.5, radiusKm: 40 },
  });
  context.after(async () => {
    await rm(directory, { recursive: true, force: true });
    if (originalDomains === undefined) delete process.env.AGENDA_VERIFIED_SOURCE_DOMAINS;
    else process.env.AGENDA_VERIFIED_SOURCE_DOMAINS = originalDomains;
    if (originalZones === undefined) delete process.env.AGENDA_ZONES_JSON;
    else process.env.AGENDA_ZONES_JSON = originalZones;
  });
  const press = new PressManager(new PressStore(directory));
  const event = await press.createEvent({
    name: "Concierto sintético API",
    artist: "Banda Sintética",
    venue: "Sala Sintética",
    city: "Ciudad Sintética",
    genres: ["Indie"],
    startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    url: "https://tickets.example.test/show",
  });
  const app = await createApp(new ContentManager(new ContentStore(directory)), press, { list: async () => [] });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/public/agenda/weekly?zone=Zona%20Norte`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.schemaVersion, "afterstage.weekly-music-agenda.v1");
    assert.equal(result.selection[0].trace.eventId, event.id);
    assert.equal(result.selection[0].verification.sourceType, "ticketing");
    assert.equal(result.selection[0].event.price, undefined);
    assert.equal(result.selection[0].visual.status, "needs-selection");
    assert.equal(result.destination.primary, "instagram");
    assert.equal((await press.snapshot()).events.length, 1);
  });
});

test("oculta una cancelación externa del catálogo público y la conserva como exclusión semanal", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-cancelled-event-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const press = new PressManager(new PressStore(directory));
  const feed = {
    list: async () => [
      {
        id: "cancelled-synthetic",
        name: "Show cancelado",
        artist: "Banda sintética",
        venue: "Sala sintética",
        city: "Ciudad sintética",
        startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        status: "cancelled" as const,
        organizerContactId: null,
        url: "https://example.test/show",
        notes: "",
        source: "synthetic-feed",
        sourceUpdatedAt: new Date().toISOString(),
      },
    ],
  };
  const app = await createApp(manager, press, feed);
  await withServer(app, async (base) => {
    assert.deepEqual(await (await fetch(`${base}/api/public/events`)).json(), []);
    const weekly = await (await fetch(`${base}/api/public/agenda/weekly`)).json();
    assert.equal(weekly.selection.length, 0);
    assert.equal(weekly.rejected.cancelled, 1);
  });
});

test("expone el catálogo público sin contactos privados y protege el directorio completo", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-directory-api-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const directoryManager = new DirectoryManager(new DirectoryStore(directory));
  await directoryManager.create({
    kind: "band",
    name: "Banda API",
    latitude: -34.6037,
    longitude: -58.3816,
    contacts: [{ name: "Manager", role: "Manager", email: "private@example.com" }],
  });
  const app = await createApp(
    manager,
    new PressManager(new PressStore(directory)),
    undefined,
    undefined,
    directoryManager,
  );
  await withServer(app, async (base) => {
    const publicResponse = await fetch(`${base}/api/public/directory?limit=999999`, {
      headers: { Authorization: `Bearer ${testTokens.admin}` },
    });
    const publicItem = (await publicResponse.json())[0];
    assert.equal(publicResponse.status, 200);
    assert.equal(publicItem.name, "Banda API");
    assert.equal(publicItem.contacts, undefined);
    const nearby = await fetch(`${base}/api/public/directory?lat=-34.60&lng=-58.38&radiusKm=5`, {
      headers: { Authorization: `Bearer ${testTokens.admin}` },
    });
    assert.equal((await nearby.json()).length, 1);
    const privateResponse = await fetch(`${base}/api/directory`, {
      headers: { Authorization: `Bearer ${testTokens.admin}` },
    });
    assert.equal(privateResponse.status, 200);
    assert.equal((await privateResponse.json())[0].contacts[0].email, "private@example.com");
    const verification = await fetch(`${base}/api/directory/${publicItem.id}/verification`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testTokens.admin}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "repost-1",
      },
      body: JSON.stringify({ status: "verified", reliabilityScore: 90 }),
    });
    assert.equal(verification.status, 200);
    assert.equal((await verification.json()).reliabilityScore, 90);
  });
});

test("aplica roles, token bearer y rate limit", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-auth-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previousRate = process.env.RATE_LIMIT;
  process.env.RATE_LIMIT = "20";
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
  );
  await withServer(app, async (base) => {
    assert.equal((await fetch(`${base}/api/content`)).status, 401);
    assert.equal((await fetch(`${base}/api/auth/me`)).status, 401);
    const identity = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${testTokens.editor}` },
    });
    assert.equal(identity.status, 200);
    assert.deepEqual((await identity.json()).user.roles, ["editor"]);
    assert.equal((await fetch(`${base}/api/public/directory`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/content`, { headers: { Authorization: `Bearer ${testTokens.auditor}` } })).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${base}/api/content`, {
          method: "POST",
          headers: { Authorization: `Bearer ${testTokens.auditor}`, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "No debe crear" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/api/content`, {
          headers: { Authorization: `Bearer ${testTokens.editor}` },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${base}/api/ops/status`, {
          headers: { Authorization: `Bearer ${testTokens.editor}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/api/press/snapshot`, {
          headers: { Authorization: `Bearer ${testTokens.editor}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${base}/api/ops/status`, {
          headers: { Authorization: `Bearer ${testTokens.admin}` },
        })
      ).status,
      200,
    );
    assert.equal((await fetch(`${base}/health`)).headers.get("x-content-type-options"), "nosniff");
  });
  if (previousRate === undefined) delete process.env.RATE_LIMIT;
  else process.env.RATE_LIMIT = previousRate;
});

test("rechaza payloads inválidos y protege rutas privadas de prensa", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-validation-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
  );
  await withServer(app, async (base) => {
    const headers = {
      Authorization: `Bearer ${testTokens.admin}`,
      "Content-Type": "application/json",
    };
    const invalid = await fetch(`${base}/api/content`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "" }),
    });
    assert.equal(invalid.status, 400);
    const privateRoute = await fetch(`${base}/api/press/snapshot`, {
      headers: { Authorization: `Bearer ${testTokens.admin}` },
    });
    assert.equal(privateRoute.status, 200);
  });
});

test("permite buscar reemplazo para una cobertura cuando el fotógrafo o notero no puede asistir", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-replacement-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const app = await createApp(manager, new PressManager(new PressStore(directory)));
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/public/submissions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${testTokens.admin}`,
        "Idempotency-Key": "public-submission-replacement-test",
      },
      body: JSON.stringify({
        kind: "Reemplazo de fotógrafo",
        title: "Buscamos fotógrafa para cubrir recital",
        description:
          "No voy a poder asistir a la fecha del sábado. Busco una fotógrafa o fotógrafo con experiencia en recitales, cámara propia y disponibilidad para entregar una selección de fotos.",
        contact: "redaccion@example.com",
      }),
    });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.accepted, true);
    const stored = await manager.required(result.id);
    assert.equal(stored.status, "approved");
    assert.equal(stored.channels.includes("website"), true);
    assert.match(stored.title, /fotógrafa/i);
    assert.match(stored.notes, /Reemplazo de fotógrafo/);
    assert.match(stored.notes, /redaccion@example.com/);
    assert.equal((await manager.store.list("published")).length, 0);
  });
});

test("expone y protege las métricas de Instagram", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-instagram-metrics-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const item = await manager.create({ title: "Post con métricas", channels: ["instagram"] });
  await manager.store.update(item.id, { remoteIds: { instagram: "media-1" } });
  const app = await createApp(manager, new PressManager(new PressStore(directory)));
  await withServer(app, async (base) => {
    assert.equal((await fetch(`${base}/api/metrics/instagram`)).status, 401);
    const refresh = await fetch(`${base}/api/content/${item.id}/metrics/instagram`, {
      method: "POST",
      headers: { Authorization: `Bearer ${testTokens.admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(refresh.status, 200);
    const refreshed = await refresh.json();
    assert.equal(refreshed.instagramMetrics.totalInteractions, 0);
    const summary = await fetch(`${base}/api/metrics/instagram`, {
      headers: { Authorization: `Bearer ${testTokens.admin}` },
    });
    assert.equal(summary.status, 200);
    const data = await summary.json();
    assert.equal(data.posts, 0);
    assert.equal(data.totals.reach, 0);
    const growth = await fetch(`${base}/api/metrics/instagram/growth?days=7&placement=story&dayType=extra`, {
      headers: { Authorization: `Bearer ${testTokens.admin}` },
    });
    assert.equal(growth.status, 200);
    const growthData = await growth.json();
    assert.equal(growthData.editorialReview.coveragePercent, null);
    assert.equal(
      (
        await fetch(`${base}/api/metrics/instagram/growth?placement=timeline`, {
          headers: { Authorization: `Bearer ${testTokens.admin}` },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/content/${item.id}/metrics/instagram`, {
          method: "POST",
          headers: { Authorization: `Bearer ${testTokens.admin}`, "Content-Type": "application/json" },
          body: JSON.stringify({ dryRun: true }),
        })
      ).status,
      200,
    );
  });
});

test("permite recompartir una nota publicada en Instagram con el permiso correspondiente", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-instagram-repost-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const calls: any[] = [];
  const publisher = {
    publish: async (item: any) => {
      calls.push(item);
      return { instagram: `media-${calls.length}`, containerId: `container-${calls.length}` };
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), undefined, publisher);
  const item = await manager.create({
    title: "Nota para recompartir",
    summary: "Una bajada",
    body: "El texto completo",
    channels: ["instagram"],
    assets: [
      {
        id: "foto",
        url: "https://example.com/foto.jpg",
        altText: "",
        credit: "Foto: Prensa",
        photoRights: {
          sourceUrl: "https://example.com/source",
          creator: "Prensa",
          license: "by",
          licenseVersion: "4.0",
          licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
          termsUrl: "https://example.com/terms",
          permissionType: "license_terms",
          evidenceUrl: "https://example.com/evidence",
          evidenceCheckedAt: new Date().toISOString(),
          allowedUses: ["instagram", "commercial", "adaptation", "platform_sublicense"],
          subjectContext: "Nota para recompartir",
          contextType: "artist_or_subject",
          documentaryPhotograph: true,
        },
      },
    ],
  });
  await manager.reviewInstagramPhoto(
    item.id,
    1,
    "admin",
    "approved",
    "La foto muestra a la banda de esta nota.",
    true,
    true,
    true,
  );
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  await manager.publish(item.id);
  const app = await createApp(manager, new PressManager(new PressStore(directory)));

  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/content/${item.id}/repost/instagram`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testTokens.admin}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "repost-1",
      },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.remoteIds.instagram, "media-2");
    assert.deepEqual(calls[1].channels, ["instagram"]);
    assert.equal(
      (
        await fetch(`${base}/api/content/${item.id}/repost/instagram`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${testTokens.admin}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "repost-1",
          },
          body: JSON.stringify({}),
        })
      ).status,
      200,
    );
    assert.equal(calls.length, 2);
    assert.equal(
      (
        await fetch(`${base}/api/content/${item.id}/repost/instagram`, {
          method: "POST",
          headers: { Authorization: `Bearer ${testTokens.admin}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/content/${item.id}/repost/instagram`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${testTokens.editor}`,
            "Content-Type": "application/json",
            "Idempotency-Key": "repost-2",
          },
          body: JSON.stringify({}),
        })
      ).status,
      403,
    );
  });
});

test("limita Instagram por permiso aunque el usuario tenga rol editorial", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-instagram-permissions-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
  );
  await withServer(app, async (base) => {
    assert.equal(
      (await fetch(`${base}/api/metrics/instagram`, { headers: { Authorization: `Bearer ${testTokens.editor}` } }))
        .status,
      403,
    );
    assert.equal(
      (await fetch(`${base}/api/metrics/instagram`, { headers: { Authorization: `Bearer ${testTokens.social}` } }))
        .status,
      200,
    );
  });
});

test("una publicación en curso bloquea el doble clic entre panel HTTP y MCP", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-instagram-cross-route-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  let release!: () => void;
  let started!: () => void;
  const publishingStarted = new Promise<void>((resolve) => (started = resolve));
  const held = new Promise<void>((resolve) => (release = resolve));
  const publisher = {
    publish: async (_item: any, _dryRun: boolean, onContainer: any, onAttempt: any, onPublished: any) => {
      calls += 1;
      await onContainer("container-cross-route");
      await onAttempt();
      started();
      await held;
      await onPublished("media-cross-route");
      return { instagram: "media-cross-route", containerId: "container-cross-route" };
    },
  } as unknown as MetaPublisher;
  const manager = new ContentManager(new ContentStore(directory), undefined, publisher);
  const item = await manager.create({
    title: "Publicación entre rutas",
    channels: ["instagram"],
    assets: [{ id: "asset", url: "https://example.test/photo.jpg", altText: "", credit: "" }],
  });
  await manager.update(item.id, { status: "review" });
  await manager.update(item.id, { status: "approved" });
  const app = await createApp(manager, new PressManager(new PressStore(directory)));
  const mcpServer = createRemoteMcpServer(
    manager,
    new PressManager(new PressStore(directory)),
    new DirectoryManager(),
    ["admin"],
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "test-token",
        clientId: "cross-route-test",
        scopes: ["instagram:publish"],
        extra: { userId: "admin", roles: ["admin"], permissions: ["instagram:publish"] },
      },
    });
  await mcpServer.connect(serverTransport);
  const mcpClient = new Client({ name: "cross-route-test", version: "1.0.0" });
  await mcpClient.connect(clientTransport);
  context.after(async () => {
    await mcpClient.close();
    await mcpServer.close();
  });

  await withServer(app, async (base) => {
    const panelRequest = fetch(`${base}/api/content/${item.id}/publish`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testTokens.admin}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    await publishingStarted;
    const mcpRequest = mcpClient.callTool({
      name: "publicar_nota_instagram",
      arguments: { id: item.id, confirmManualPublication: true },
    });
    release();
    const [panelResponse, mcpResponse] = await Promise.all([panelRequest, mcpRequest]);
    assert.equal(panelResponse.status, 200);
    assert.equal(mcpResponse.isError, true);
    assert.match(
      (mcpResponse as { content: Array<{ type: string; text?: string }> }).content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join(" "),
      /resultado de Instagram es incierto|está en curso/i,
    );
    assert.equal(calls, 1);
    assert.equal((await manager.required(item.id)).remoteIds.instagram, "media-cross-route");
  });
});

test("permite previsualizar duplicados y rechaza guardar una coincidencia fuerte", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-app-duplicates-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  await manager.create({ title: "Festival repetido", body: "Cobertura completa del festival." });
  const app = await createApp(manager, new PressManager(new PressStore(directory)));
  await withServer(app, async (base) => {
    const preview = await fetch(`${base}/api/content/duplicates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${testTokens.admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Festival repetido", body: "Otra versión." }),
    });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).length, 1);
    const duplicate = await fetch(`${base}/api/content`, {
      method: "POST",
      headers: { Authorization: `Bearer ${testTokens.admin}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Festival repetido", body: "Cobertura completa del festival." }),
    });
    assert.equal(duplicate.status, 409);
  });
});

test("guarda una nota redactada por el agente desde el endpoint autenticado", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-ai-api-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const app = await createApp(manager, new PressManager(new PressStore(directory)));

  await withServer(app, async (base) => {
    const response = await fetch(`${base}/api/content/with-ai`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${testTokens.editor}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Nota generada por el agente",
        summary: "Bajada",
        body: "La banda presenta una fecha nueva en la ciudad.",
        tags: ["api"],
      }),
    });
    assert.equal(response.status, 201);
    const note = await response.json();
    assert.equal(note.title, "Nota generada por el agente");
    assert.equal(note.status, "draft");
    assert.equal((await manager.required(note.id)).status, "draft");
  });
});

test("deduplica la creación HTTP de piezas sociales con la misma clave MCP", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-social-idempotency-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(directory),
    undefined,
    undefined,
    new MediaAssetStore(directory, "https://afterstage.test"),
  );
  const press = new PressManager(new PressStore(directory));
  const templates = new MemorySocialTemplateStore();
  await templates.init();
  const template = (await templates.list({ status: "published", type: "post" }))[0]!;
  const app = await createApp(
    manager,
    press,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    templates,
  );
  const mcpServer = createRemoteMcpServer(manager, press, new DirectoryManager(), undefined, undefined, templates);
  const [mcpClientTransport, mcpServerTransport] = InMemoryTransport.createLinkedPair();
  const send = mcpClientTransport.send.bind(mcpClientTransport);
  mcpClientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "contract-token",
        clientId: "contract-client",
        scopes: ["notes:write"],
        extra: { userId: "admin", roles: ["admin"], permissions: [] },
      },
    });
  await mcpServer.connect(mcpServerTransport);
  const mcpClient = new Client({ name: "cross-channel-contract", version: "1.0.0" });
  await mcpClient.connect(mcpClientTransport);
  context.after(async () => {
    await mcpClient.close();
    await mcpServer.close();
  });
  const image = (
    await sharp({ create: { width: 64, height: 80, channels: 3, background: "#aa2255" } })
      .jpeg()
      .toBuffer()
  ).toString("base64");
  const payload = {
    templateId: template.id,
    type: "post",
    title: "Borrador HTTP de prueba",
    instagramCopy: "Copy de prueba",
    slides: [{ image: { base64: image, altText: "Prueba" }, text: "Texto de prueba" }],
    source: "Fuente de prueba",
  };
  await withServer(app, async (base) => {
    const request = (body: typeof payload) =>
      fetch(`${base}/api/social-publication`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${testTokens.admin}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "social-cross-channel-1",
        },
        body: JSON.stringify(body),
      });
    const created = await request(payload);
    const replay = await request(payload);
    const conflict = await request({ ...payload, title: "Otro borrador" });
    const mcpReplay = await mcpClient.callTool({
      name: "crear_pieza_instagram",
      arguments: { ...payload, idempotencyKey: "social-cross-channel-1" },
    });
    assert.equal(created.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(conflict.status, 409);
    const firstResult = await created.json();
    assert.deepEqual(await replay.json(), firstResult);
    assert.equal(mcpReplay.isError, undefined);
    assert.deepEqual(mcpReplay.structuredContent, firstResult);
    assert.equal((await manager.store.list()).length, 1);
    const operations = JSON.parse(await readFile(path.join(directory, "press-idempotency.json"), "utf8")) as Array<{
      result?: Record<string, unknown>;
      status: string;
    }>;
    assert.equal(operations.length, 1);
    assert.equal(operations[0]?.status, "completed");
    assert.deepEqual(Object.keys(operations[0]?.result ?? {}), ["id"]);
  });
});

test("los reportes requieren sesión y solo admin puede ver y resolver los ajenos", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-bug-api-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const entries: BugReport[] = [];
  const reports = new BugReportManager({
    async create(report) {
      entries.push(report);
    },
    async listForReporter(reporterId) {
      return entries.filter((report) => report.reporterId === reporterId);
    },
    async listAll() {
      return entries;
    },
    async resolve(id) {
      const report = entries.find((entry) => entry.id === id && entry.status === "OPEN");
      if (!report) return undefined;
      report.status = "RESOLVED";
      report.resolvedAt = new Date().toISOString();
      return report;
    },
  });
  const app = await createApp(
    new ContentManager(new ContentStore(directory)),
    new PressManager(new PressStore(directory)),
    ...([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ] as const),
    reports,
  );
  await withServer(app, async (base) => {
    const send = (route: string, authorization?: string, method = "GET", body?: object) =>
      fetch(`${base}${route}`, {
        method,
        headers: {
          ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    assert.equal((await send("/api/bug-reports")).status, 401);
    assert.equal((await send("/api/bug-reports", undefined, "POST", {})).status, 401);
    const created = await send("/api/bug-reports", testTokens.editor, "POST", {
      title: "No guarda el borrador",
      description: "Al intentar guardar la nota aparece un error.",
    });
    assert.equal(created.status, 201);
    const { report } = (await created.json()) as { report: BugReport };
    assert.equal(report.reporterId, "editor");
    const other = await send("/api/bug-reports", testTokens.auditor);
    assert.deepEqual(await other.json(), { reports: [] });
    assert.equal((await send("/api/admin/bug-reports", testTokens.editor)).status, 403);
    const admin = await send("/api/admin/bug-reports", testTokens.admin);
    assert.equal(admin.status, 200);
    const resolved = await send(`/api/admin/bug-reports/${report.id}/resolve`, testTokens.admin, "PATCH");
    assert.equal(resolved.status, 200);
    assert.equal(((await resolved.json()) as { report: BugReport }).report.status, "RESOLVED");
  });
});
