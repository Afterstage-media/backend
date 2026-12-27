import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  createInstagramOAuthState,
  facebookInstagramAuthorizationUrl,
  facebookInstagramDeletionAuthorizationUrl,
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
    const deletion = new URL(facebookInstagramDeletionAuthorizationUrl("owner-1", "ig-account-1"));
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
  } finally {
    if (previous.key === undefined) delete process.env.META_TOKEN_ENCRYPTION_KEY;
    else process.env.META_TOKEN_ENCRYPTION_KEY = previous.key;
    if (previous.appId === undefined) delete process.env.META_INSTAGRAM_APP_ID;
    else process.env.META_INSTAGRAM_APP_ID = previous.appId;
    if (previous.base === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previous.base;
  }
});
