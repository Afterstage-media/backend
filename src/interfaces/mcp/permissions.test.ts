import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../http/app.js";
import { issueAccessToken, userForWorkspace, type ActiveUser, type UserDirectory } from "../http/security.js";
import { ContentManager } from "../../application/content-manager.js";
import { PressManager } from "../../application/press-manager.js";
import { MemoryMcpOAuthStore, McpOAuthProvider } from "./oauth.js";
import { canUseTool, toolScopes } from "./policy.js";

test("instagram:delete sigue el acceso web de admin y permiso explícito para otros roles", () => {
  const tools = ["eliminar_publicacion_instagram", "registrar_retiro_manual_instagram", "verificar_retiro_instagram"];
  for (const name of tools) {
    assert.equal(canUseTool({ roles: ["admin"], permissions: [] }, ["instagram:delete"], name), true);
    assert.equal(canUseTool({ roles: ["editor"], permissions: [] }, ["instagram:delete"], name), false);
    assert.equal(
      canUseTool({ roles: ["social"], permissions: ["instagram:delete"] }, ["instagram:delete"], name),
      true,
    );
  }
});

test("MCP deriva capacidades globales desde el rol vigente", () => {
  const scope = ["capabilities:role-derived"];
  assert.equal(
    canUseTool({ roles: ["admin"], permissions: [] }, scope, "eliminar_publicacion_instagram"),
    true,
  );
  assert.equal(
    canUseTool({ roles: ["editor"], permissions: [] }, scope, "crear_nota"),
    true,
  );
  assert.equal(
    canUseTool({ roles: ["editor"], permissions: [] }, scope, "eliminar_publicacion_instagram"),
    false,
  );
  assert.equal(
    canUseTool({ roles: ["auditor"], permissions: [] }, scope, "listar_notas"),
    true,
  );
  assert.equal(
    canUseTool({ roles: ["auditor"], permissions: [] }, scope, "crear_nota"),
    false,
  );
  assert.equal(
    canUseTool({ roles: ["social"], permissions: [] }, scope, "eliminar_publicacion_instagram"),
    false,
  );
  assert.equal(
    canUseTool(
      { roles: ["social"], permissions: ["instagram:delete"] },
      scope,
      "eliminar_publicacion_instagram",
    ),
    true,
  );
  assert.equal(
    canUseTool({ roles: ["admin"], permissions: [] }, scope, "crear_nota", ["listar_notas"]),
    false,
  );

  toolScopes.future_role_derived_test_tool = ["notes:write"];
  try {
    assert.equal(
      canUseTool({ roles: ["editor"], permissions: [] }, scope, "future_role_derived_test_tool"),
      true,
    );
    assert.equal(
      canUseTool({ roles: ["auditor"], permissions: [] }, scope, "future_role_derived_test_tool"),
      false,
    );
  } finally {
    delete toolScopes.future_role_derived_test_tool;
  }
});

test("UI y MCP aplican permisos vigentes por workspace y límites del grant", async (context) => {
  const previous = {
    workspace: process.env.AFTERSTAGE_WORKSPACE_ID,
    url: process.env.PUBLIC_BASE_URL,
    secret: process.env.JWT_SECRET,
  };
  process.env.AFTERSTAGE_WORKSPACE_ID = "workspace-a";
  process.env.PUBLIC_BASE_URL = "https://afterstage.test";
  process.env.JWT_SECRET = "isolated-test-secret";
  context.after(() => {
    for (const [key, value] of Object.entries({
      AFTERSTAGE_WORKSPACE_ID: previous.workspace,
      PUBLIC_BASE_URL: previous.url,
      JWT_SECRET: previous.secret,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const user: ActiveUser = {
    id: "synthetic-user",
    roles: ["admin"],
    permissions: [],
    active: true,
    workspaceAccess: {
      "workspace-a": { roles: ["editor"], permissions: [] },
      "workspace-b": { roles: ["auditor"], permissions: [] },
    },
  };
  const users: UserDirectory = { findActiveUser: async (id) => (id === user.id ? user : undefined) };
  const store = new MemoryMcpOAuthStore();
  const resource = new URL("https://afterstage.test/mcp");
  const provider = new McpOAuthProvider({
    store,
    users,
    resourceUrl: resource,
    issuerUrl: new URL("https://afterstage.test/"),
  });
  const client = {
    client_id: "synthetic-client",
    redirect_uris: ["http://127.0.0.1/callback"],
    token_endpoint_auth_method: "none",
  };
  const response = {
    locals: {},
    set() {
      return this;
    },
    type() {
      return this;
    },
    send() {
      return this;
    },
  };
  let requestId = "";
  const createPending = store.createPendingAuthorization.bind(store);
  store.createPendingAuthorization = async (input) => {
    const id = await createPending(input);
    requestId = id;
    return id;
  };
  let html = "";
  const approval = {
    ...response,
    send(body: string) {
      html = body;
      return this;
    },
  };
  await provider.authorize(
    client,
    {
      redirectUri: client.redirect_uris[0]!,
      codeChallenge: "challenge",
      scopes: ["notes:read", "notes:write"],
      resource,
    },
    response as never,
  );
  await provider.approveAuthorization(requestId, user.id, approval as never);
  const code = new URL(
    html.match(/<textarea readonly>(.*?)<\/textarea>/)![1]!.replaceAll("&amp;", "&"),
  ).searchParams.get("code")!;
  const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, client.redirect_uris[0], resource);
  const app = await createApp(new ContentManager(), new PressManager(), undefined, users, undefined, undefined, store);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  context.after(
    () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const rpc = async (token: string, method: string, params?: unknown) => {
    const result = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    const body = await result.text();
    if (!result.ok) return { status: result.status, body: undefined };
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    return {
      status: result.status,
      body: JSON.parse(data ? data.slice(6) : body) as {
        result?: {
          tools?: { name: string }[];
          isError?: boolean;
          structuredContent?: { effectiveToolNames?: string[] };
        };
      },
    };
  };
  const names = async (token: string) =>
    (await rpc(token, "tools/list")).body?.result?.tools?.map((tool) => tool.name) ?? [];
  const ui = (token: string, path: string, method = "GET") =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
  const web = issueAccessToken(userForWorkspace(user)!);
  assert.equal((await ui(web, "/api/content")).status, 200);
  const connectedTools = await names(tokens.access_token);
  assert.ok(connectedTools.includes("crear_nota"));
  assert.ok(connectedTools.includes("listar_notas"));
  assert.ok(!connectedTools.includes("publicar_nota_instagram"));
  const profile = await rpc(tokens.access_token, "tools/call", {
    name: "get_profile",
    arguments: {},
  });
  assert.deepEqual(profile.body?.result?.structuredContent?.effectiveToolNames, [...connectedTools].sort());
  assert.notEqual((await ui(web, "/api/content", "POST")).status, 403);
  const limited = await store.createAccessToken({
    clientId: client.client_id,
    userId: user.id,
    scopes: ["notes:read"],
    resource: resource.href,
    workspace: "workspace-a",
    grantedTools: ["listar_notas"],
    expiresAt: Date.now() + 60000,
  });
  assert.deepEqual(await names(limited), ["listar_notas"]);
  const forbidden = await rpc(limited, "tools/call", { name: "crear_nota", arguments: {} });
  assert.ok(forbidden.body?.result?.isError || forbidden.status >= 400 || !forbidden.body?.result);
  assert.equal(canUseTool(userForWorkspace(user)!, ["notes:read"], "future_tool"), false);
  user.workspaceAccess!["workspace-a"] = { roles: ["auditor"], permissions: [] };
  // The web access token is an identity/session credential; role changes in the
  // directory take effect immediately without forcing the user to log in again.
  assert.equal((await ui(web, "/api/content")).status, 200);
  const auditorWeb = issueAccessToken(userForWorkspace(user)!);
  assert.equal((await ui(auditorWeb, "/api/content")).status, 200);
  assert.equal((await ui(auditorWeb, "/api/content", "POST")).status, 403);
  assert.ok(!(await names(tokens.access_token)).includes("crear_nota"));
  const denied = await rpc(tokens.access_token, "tools/call", { name: "crear_nota", arguments: {} });
  assert.ok(denied.body?.result?.isError || denied.status >= 400 || !denied.body?.result);
  process.env.AFTERSTAGE_WORKSPACE_ID = "workspace-b";
  assert.equal((await rpc(tokens.access_token, "tools/list")).status, 401);
  assert.equal((await ui(auditorWeb, "/api/content")).status, 401);
  const otherWeb = issueAccessToken(userForWorkspace(user)!);
  assert.equal((await ui(otherWeb, "/api/content")).status, 200);
  await assert.rejects(() => provider.verifyAccessToken(tokens.access_token));
  process.env.AFTERSTAGE_WORKSPACE_ID = "workspace-a";
  delete user.workspaceAccess!["workspace-a"];
  assert.equal((await rpc(tokens.access_token, "tools/list")).status, 401);
});
