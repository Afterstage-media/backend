import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  createInstagramOAuthState,
  facebookInstagramAuthorizationUrl,
  facebookInstagramDeletionAuthorizationUrl,
  exchangeFacebookInstagramDeletionCode,
  InstagramOAuthDiagnosticError,
  readInstagramOAuthState,
} from "./instagram-oauth.js";

test("firma y valida el estado OAuth sin incluir tokens", () => {
  const previousKey = process.env.META_TOKEN_ENCRYPTION_KEY;
  process.env.META_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  try {
    const state = createInstagramOAuthState("admin");
    const parsed = readInstagramOAuthState(state);
    assert.equal(parsed.actorId, "admin");
    assert.ok(parsed.nonce);
    assert.ok(!state.includes("access_token"));
    assert.throws(() => readInstagramOAuthState(`${state}x`), /Estado OAuth inválido/);
  } finally {
    if (previousKey === undefined) delete process.env.META_TOKEN_ENCRYPTION_KEY;
    else process.env.META_TOKEN_ENCRYPTION_KEY = previousKey;
  }
});

test("el consentimiento de retiros es separado y queda ligado a la cuenta esperada", () => {
  const previous = {
    key: process.env.META_TOKEN_ENCRYPTION_KEY,
    appId: process.env.META_INSTAGRAM_APP_ID,
    base: process.env.PUBLIC_BASE_URL,
  };
  process.env.META_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.META_INSTAGRAM_APP_ID = "fixture-app";
  process.env.PUBLIC_BASE_URL = "https://afterstage.example";
  try {
    const regular = new URL(facebookInstagramAuthorizationUrl("owner-1"));
    const deletion = new URL(facebookInstagramDeletionAuthorizationUrl("owner-1", "ig-account-1", "afterstageok"));
    assert.ok(!regular.searchParams.get("scope")?.includes("instagram_manage_contents"));
    assert.deepEqual(deletion.searchParams.get("scope")?.split(",").sort(), [
      "instagram_basic",
      "instagram_manage_contents",
      "pages_read_engagement",
      "pages_show_list",
    ]);
    const state = readInstagramOAuthState(deletion.searchParams.get("state")!);
    assert.equal(state.provider, "facebook-delete");
    assert.equal(state.actorId, "owner-1");
    assert.equal(state.expectedAccountId, "ig-account-1");
    assert.equal(state.expectedAccountUsername, "afterstageok");
  } finally {
    if (previous.key === undefined) delete process.env.META_TOKEN_ENCRYPTION_KEY;
    else process.env.META_TOKEN_ENCRYPTION_KEY = previous.key;
    if (previous.appId === undefined) delete process.env.META_INSTAGRAM_APP_ID;
    else process.env.META_INSTAGRAM_APP_ID = previous.appId;
    if (previous.base === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previous.base;
  }
});

test("Facebook Login puede vincular por username cuando el ID usa otro contexto de API", async () => {
  const previous = {
    version: process.env.META_API_VERSION,
    appId: process.env.META_INSTAGRAM_APP_ID,
    secret: process.env.META_INSTAGRAM_APP_SECRET,
    redirect: process.env.META_INSTAGRAM_REDIRECT_URI,
  };
  const originalFetch = globalThis.fetch;
  process.env.META_API_VERSION = "v24.0";
  process.env.META_INSTAGRAM_APP_ID = "fixture-app";
  process.env.META_INSTAGRAM_APP_SECRET = "fixture-secret";
  process.env.META_INSTAGRAM_REDIRECT_URI = "https://afterstage.example/callback";
  const responses = [
    { access_token: "short-user-token" },
    { access_token: "long-user-token", expires_in: 5000 },
    {
      data: [
        { permission: "instagram_basic", status: "granted" },
        { permission: "instagram_manage_contents", status: "granted" },
        { permission: "pages_show_list", status: "granted" },
        { permission: "pages_read_engagement", status: "granted" },
      ],
    },
    { id: "facebook-user" },
    {
      data: [
        {
          id: "page-id",
          name: "Afterstage",
          instagram_business_account: { id: "facebook-context-ig-id", username: "AfterStageOK" },
        },
      ],
    },
  ];
  globalThis.fetch = (async () => new Response(JSON.stringify(responses.shift()), { status: 200 })) as typeof fetch;
  try {
    const result = await exchangeFacebookInstagramDeletionCode(
      "single-use-code-fixture",
      "instagram-login-id",
      "afterstageok",
    );
    assert.equal(result.accountId, "instagram-login-id");
    assert.equal(result.providerAccountId, "facebook-context-ig-id");
    assert.equal(result.username, "AfterStageOK");
    assert.equal(result.facebookUserId, "facebook-user");
    assert.equal(result.accessToken, "long-user-token");
    assert.equal(responses.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries({
      META_API_VERSION: previous.version,
      META_INSTAGRAM_APP_ID: previous.appId,
      META_INSTAGRAM_APP_SECRET: previous.secret,
      META_INSTAGRAM_REDIRECT_URI: previous.redirect,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("rechaza una cuenta de Page distinta y devuelve un diagnóstico sin datos de Meta", async () => {
  const previous = {
    appId: process.env.META_INSTAGRAM_APP_ID,
    secret: process.env.META_INSTAGRAM_APP_SECRET,
    redirect: process.env.META_INSTAGRAM_REDIRECT_URI,
  };
  const originalFetch = globalThis.fetch;
  process.env.META_INSTAGRAM_APP_ID = "fixture-app";
  process.env.META_INSTAGRAM_APP_SECRET = "fixture-secret";
  process.env.META_INSTAGRAM_REDIRECT_URI = "https://afterstage.example/callback";
  const responses = [
    { access_token: "short-user-token" },
    { access_token: "long-user-token" },
    {
      data: [
        { permission: "instagram_basic", status: "granted" },
        { permission: "instagram_manage_contents", status: "granted" },
        { permission: "pages_show_list", status: "granted" },
        { permission: "pages_read_engagement", status: "granted" },
      ],
    },
    { id: "facebook-user" },
    { data: [{ id: "page-id", instagram_business_account: { id: "different-account", username: "otheraccount" } }] },
  ];
  globalThis.fetch = (async () => new Response(JSON.stringify(responses.shift()), { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(
      () => exchangeFacebookInstagramDeletionCode("single-use-code-fixture", "instagram-login-id", "afterstageok"),
      (error: unknown) => {
        assert.ok(error instanceof InstagramOAuthDiagnosticError);
        assert.equal(error.stage, "account_match");
        assert.equal(error.reason, "account_not_found");
        assert.doesNotMatch(error.message, /token|code|different-account|otheraccount/i);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries({
      META_INSTAGRAM_APP_ID: previous.appId,
      META_INSTAGRAM_APP_SECRET: previous.secret,
      META_INSTAGRAM_REDIRECT_URI: previous.redirect,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
