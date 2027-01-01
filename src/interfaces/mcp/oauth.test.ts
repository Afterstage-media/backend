import assert from "node:assert/strict";
import test from "node:test";
import { type ActiveUser, type UserDirectory } from "../http/security.js";
import { MemoryMcpOAuthStore, McpOAuthProvider, mcpScopeRoles } from "./oauth.js";
import { completeLegacyCatalogTools } from "./policy.js";

const response = () => {
  const result: { body?: string; redirectTo?: string; redirectStatus?: number } = {};
  return {
    result,
    locals: {},
    status(status: number) {
      result.redirectStatus = status;
      return this;
    },
    type() {
      return this;
    },
    send(body: string) {
      result.body = body;
      return this;
    },
    redirect(status: number, url: string) {
      result.redirectStatus = status;
      result.redirectTo = url;
      return this;
    },
    set() {
      return this;
    },
  };
};

test("emite tokens OAuth por usuario, cliente y scope sin credenciales en entorno", async () => {
  const user: ActiveUser = { id: "editor-1", roles: ["editor"], permissions: [], active: true };
  const users: UserDirectory = {
    findActiveUser: async (id: string) => (id === user.id ? user : undefined),
  };
  const resourceUrl = new URL("https://afterstage.ar/mcp");
  const store = new MemoryMcpOAuthStore();
  const provider = new McpOAuthProvider({
    store,
    users,
    resourceUrl,
    issuerUrl: new URL("https://afterstage.ar/"),
  });
  const client = {
    client_id: "codex-client",
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: ["http://127.0.0.1:43123/callback"],
    token_endpoint_auth_method: "none",
  };
  await provider.clientsStore.registerClient(client);

  const authorization = response();
  await provider.authorize(
    client,
    {
      redirectUri: client.redirect_uris[0]!,
      codeChallenge: "challenge",
      scopes: ["capabilities:role-derived"],
      state: "state-1",
      resource: resourceUrl,
    },
    authorization as never,
  );
  const requestId = authorization.result.body?.match(/name="request_id" value="([^"]+)"/)?.[1];
  assert.ok(requestId);
  assert.doesNotMatch(authorization.result.body ?? "", /name="password"/);
  assert.match(authorization.result.body ?? "", /Abrir Afterstage e iniciar sesión/);

  const approval = response();
  await provider.approveAuthorization(requestId, user.id, approval as never);
  const callbackUrl =
    approval.result.redirectTo ??
    approval.result.body?.match(/<textarea readonly>(.*?)<\/textarea>/)?.[1]?.replaceAll("&amp;", "&");
  const code = new URL(callbackUrl!).searchParams.get("code");
  assert.ok(code);
  assert.equal(await provider.challengeForAuthorizationCode(client, code), "challenge");

  const duplicateApproval = response();
  await provider.approveAuthorization(requestId, user.id, duplicateApproval as never);
  const duplicateCallbackUrl =
    duplicateApproval.result.redirectTo ??
    duplicateApproval.result.body?.match(/<textarea readonly>(.*?)<\/textarea>/)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(duplicateCallbackUrl);
  assert.notEqual(new URL(duplicateCallbackUrl).searchParams.get("code"), code);

  const tokens = await provider.exchangeAuthorizationCode(
    client,
    code,
    undefined,
    client.redirect_uris[0],
    resourceUrl,
  );
  assert.equal(tokens.token_type, "bearer");
  assert.equal(tokens.scope, "capabilities:role-derived");
  assert.ok(tokens.refresh_token);

  const authInfo = await provider.verifyAccessToken(tokens.access_token);
  assert.equal(authInfo.extra?.userId, user.id);
  assert.deepEqual(authInfo.extra?.roles, ["editor"]);
  assert.deepEqual(authInfo.extra?.permissions, []);
  assert.ok(Array.isArray(authInfo.extra?.grantedTools));
  assert.equal(authInfo.extra?.toolGrantPolicy, "scope_derived");
  assert.ok(authInfo.extra.grantedTools.includes("crear_nota"));
  assert.ok(!authInfo.extra.grantedTools.includes("eliminar_publicacion_instagram"));
  assert.ok(authInfo.extra.grantedTools.includes("recuperar_fallo_publicacion"));
  assert.ok(!authInfo.extra.grantedTools.includes("publicar_nota_instagram"));
  assert.deepEqual(authInfo.scopes, ["capabilities:role-derived"]);
  const grants = await store.listAccessGrants(user.id);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.clientId, client.client_id);
  assert.deepEqual(grants[0]?.scopes, ["capabilities:role-derived"]);
  user.roles = ["auditor"];
  const refreshedRole = await provider.verifyAccessToken(tokens.access_token);
  const refreshedTools = refreshedRole.extra?.grantedTools;
  assert.ok(Array.isArray(refreshedTools));
  assert.ok(refreshedTools.includes("listar_notas"));
  assert.ok(!refreshedTools.includes("crear_nota"));
  assert.deepEqual(refreshedRole.extra?.roles, ["auditor"]);
  assert.equal(await store.revokeAccessGrant(user.id, grants[0]!.id), true);
  await assert.rejects(() => provider.verifyAccessToken(tokens.access_token), /access token no es válido/);

  const webClient = {
    ...client,
    client_id: "chatgpt-client",
    redirect_uris: ["https://chatgpt.com/connector/oauth/callback"],
  };
  await provider.clientsStore.registerClient(webClient);
  const webAuthorization = response();
  await provider.authorize(
    webClient,
    {
      redirectUri: webClient.redirect_uris[0]!,
      codeChallenge: "web-challenge",
      scopes: ["notes:read"],
      resource: resourceUrl,
    },
    webAuthorization as never,
  );
  const webRequestId = webAuthorization.result.body?.match(/name="request_id" value="([^"]+)"/)?.[1];
  assert.ok(webRequestId);
  const webApproval = response();
  await provider.approveAuthorization(webRequestId, user.id, webApproval as never);
  assert.equal(webApproval.result.redirectStatus, 200);
  assert.match(webApproval.result.body ?? "", /Redirigiendo a ChatGPT/);
  const webCallbackUrl = webApproval.result.body
    ?.match(/<a href="([^"]+)">Continuar a ChatGPT/)?.[1]
    ?.replaceAll("&amp;", "&");
  assert.equal(new URL(webCallbackUrl!).origin, "https://chatgpt.com");
  assert.equal(new URL(webCallbackUrl!).searchParams.get("iss"), "https://afterstage.ar/");
});

test("refresca tools derivadas de scopes actuales y preserva grants explícitos limitados y RBAC revocado", async () => {
  const user: ActiveUser = { id: "scope-editor", roles: ["editor"], permissions: [], active: true };
  const users: UserDirectory = { findActiveUser: async (id) => (id === user.id ? user : undefined) };
  const resourceUrl = new URL("https://afterstage.test/mcp");
  const store = new MemoryMcpOAuthStore();
  const provider = new McpOAuthProvider({
    store,
    users,
    resourceUrl,
    issuerUrl: new URL("https://afterstage.test/"),
  });
  const client = {
    client_id: "scope-derived-client",
    redirect_uris: ["http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  };
  await provider.clientsStore.registerClient(client);
  const createRefresh = (patch: Record<string, unknown> = {}) =>
    store.createRefreshToken({
      clientId: client.client_id,
      userId: user.id,
      scopes: ["notes:read", "notes:write"],
      workspace: "afterstage",
      resource: resourceUrl.href,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      ...patch,
    } as never);

  // Pre-tool-list grants had scopes but no per-tool restriction. A new tool
  // within those scopes becomes visible after refresh/recataloging.
  const oldBroadRefresh = await createRefresh();
  const broadTokens = await provider.exchangeRefreshToken(client, oldBroadRefresh, undefined, resourceUrl);
  let broadAuth = await provider.verifyAccessToken(broadTokens.access_token);
  assert.equal(broadAuth.extra?.toolGrantPolicy, "scope_derived");
  assert.ok((broadAuth.extra?.grantedTools as string[]).includes("recuperar_fallo_publicacion"));
  assert.ok((broadAuth.extra?.grantedTools as string[]).includes("listar_cola_revision_ia"));
  assert.ok(!(broadAuth.extra?.grantedTools as string[]).includes("publicar_nota_instagram"));
  const narrowedTokens = await provider.exchangeRefreshToken(
    client,
    broadTokens.refresh_token!,
    ["notes:read"],
    resourceUrl,
  );
  const narrowedAuth = await provider.verifyAccessToken(narrowedTokens.access_token);
  assert.equal(narrowedTokens.scope, "notes:read");
  assert.ok(!(narrowedAuth.extra?.grantedTools as string[]).includes("recuperar_fallo_publicacion"));
  await assert.rejects(
    () =>
      provider.exchangeRefreshToken(client, narrowedTokens.refresh_token!, ["notes:read", "notes:write"], resourceUrl),
    /No se puede ampliar el scope/i,
  );

  // A stored per-tool list without a scope-derived marker is treated as
  // explicit; refreshing must not widen it to other tools in the same scope.
  const explicitRefresh = await createRefresh({ grantedTools: ["listar_notas"] });
  const explicitTokens = await provider.exchangeRefreshToken(client, explicitRefresh, undefined, resourceUrl);
  const explicitAuth = await provider.verifyAccessToken(explicitTokens.access_token);
  assert.equal(explicitAuth.extra?.toolGrantPolicy, "explicit");
  assert.deepEqual(explicitAuth.extra?.grantedTools, ["listar_notas"]);

  // Current RBAC is re-evaluated against an otherwise valid, unexpired token.
  user.roles = ["auditor"];
  broadAuth = await provider.verifyAccessToken(broadTokens.access_token);
  const currentTools = broadAuth.extra?.grantedTools as string[];
  assert.ok(currentTools.includes("listar_cola_revision_ia"));
  assert.ok(!currentTools.includes("recuperar_fallo_publicacion"));
  assert.ok(!currentTools.includes("actualizar_estandares_publicaciones"));
  assert.deepEqual(explicitAuth.extra?.grantedTools, ["listar_notas"]);
});

test("migra un snapshot histórico completo a permisos RBAC por usuario y conserva grants limitados", async () => {
  const user: ActiveUser = { id: "fede-admin-fixture", roles: ["admin"], permissions: [], active: true };
  const users: UserDirectory = { findActiveUser: async (id) => (id === user.id ? user : undefined) };
  const resourceUrl = new URL("https://afterstage.test/mcp");
  const store = new MemoryMcpOAuthStore();
  const provider = new McpOAuthProvider({
    store,
    users,
    resourceUrl,
    issuerUrl: new URL("https://afterstage.test/"),
  });
  const client = {
    client_id: "legacy-full-catalog-client",
    redirect_uris: ["http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  };
  await provider.clientsStore.registerClient(client);
  const scopes = [
    "agenda:read",
    "agenda:write",
    "directory:read",
    "directory:write",
    "instagram:publish",
    "mail:read",
    "mail:reply",
    "mail:write",
    "notes:read",
    "notes:write",
    "platform:read",
    "platform:write",
    "replacements:read",
    "voice:read",
    "voice:write",
  ];
  const oldFullCatalog = completeLegacyCatalogTools(user, scopes);
  assert.equal(oldFullCatalog.length, 81);
  const createRefresh = (id: string, grantedTools: string[]) =>
    store.createRefreshToken({
      clientId: client.client_id,
      userId: user.id,
      scopes,
      workspace: "afterstage",
      resource: resourceUrl.href,
      grantId: id,
      grantedTools,
      toolGrantPolicy: "explicit",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

  const fullRefresh = await createRefresh("historical-full-catalog", oldFullCatalog);
  const fullTokens = await provider.exchangeRefreshToken(client, fullRefresh, undefined, resourceUrl);
  const fullAuth = await provider.verifyAccessToken(fullTokens.access_token);
  assert.equal(fullAuth.extra?.toolGrantPolicy, "scope_derived");
  assert.equal(fullAuth.extra?.toolGrantPolicySource, "legacy_full_catalog_snapshot");
  const migratedTools = fullAuth.extra?.grantedTools as string[];
  assert.ok(migratedTools.includes("recuperar_fallo_publicacion"));
  assert.ok(migratedTools.includes("listar_cola_revision_ia"));
  assert.ok(!migratedTools.includes("eliminar_publicacion_instagram"));

  const limitedRefresh = await createRefresh("historical-limited", ["get_profile", "listar_notas"]);
  const limitedTokens = await provider.exchangeRefreshToken(client, limitedRefresh, undefined, resourceUrl);
  const limitedAuth = await provider.verifyAccessToken(limitedTokens.access_token);
  assert.equal(limitedAuth.extra?.toolGrantPolicy, "explicit");
  assert.equal(limitedAuth.extra?.toolGrantPolicySource, "token_metadata");
  assert.deepEqual(limitedAuth.extra?.grantedTools, ["get_profile", "listar_notas"]);

  // The migrated grant still follows current RBAC; a role change removes writes
  // from an otherwise unexpired token and does not restore the saved tool list.
  user.roles = ["auditor"];
  const revokedRoleAuth = await provider.verifyAccessToken(fullTokens.access_token);
  const revokedTools = revokedRoleAuth.extra?.grantedTools as string[];
  assert.equal(revokedRoleAuth.extra?.toolGrantPolicy, "scope_derived");
  assert.ok(revokedTools.includes("listar_notas"));
  assert.ok(!revokedTools.includes("recuperar_fallo_publicacion"));
});

test("solo administradores pueden autorizar la gestión global de reportes", () => {
  assert.deepEqual(mcpScopeRoles["bug_reports:admin"], ["admin"]);
  assert.equal(mcpScopeRoles["bug_reports:read"].includes("editor"), true);
  assert.equal((mcpScopeRoles["bug_reports:admin"] as readonly string[]).includes("editor"), false);
});
