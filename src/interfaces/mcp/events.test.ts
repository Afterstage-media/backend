import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { ContentManager } from "../../application/content-manager.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import { PressManager } from "../../application/press-manager.js";
import { MemoryMcpOAuthStore } from "./oauth.js";
import { createRemoteMcpServer } from "./remote.js";
import {
  sendWebhookEvent,
  signedVerificationChallenge,
  subscriptionIdentity,
  verifiedCallbackRequest,
} from "./events.js";

const responseSchema = z.object({
  events: z.array(z.unknown()).optional(),
  id: z.string().optional(),
  refreshBefore: z.string().optional(),
  cursor: z.null().optional(),
  truncated: z.boolean().optional(),
  unsubscribed: z.boolean().optional(),
});
const request = (method: string, params?: Record<string, unknown>) =>
  ({ method, ...(params ? { params } : {}) }) as never;

const connect = async (
  eventFlag: boolean,
  ownerId = "owner-a",
  verifier: (url: string, secret: string, id: string) => Promise<void> = async () => {},
) => {
  if (eventFlag) process.env.MCP_EVENTS_ENABLED = "true";
  else delete process.env.MCP_EVENTS_ENABLED;
  const store = new MemoryMcpOAuthStore();
  const server = createRemoteMcpServer(
    new ContentManager(),
    new PressManager(),
    new DirectoryManager(),
    ["editor"],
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
    store,
    verifier,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const serverMessages: unknown[] = [];
  const serverSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => {
    serverMessages.push(message);
    return serverSend(message, options);
  };
  const authInfo = {
    token: "synthetic",
    clientId: "synthetic-client",
    scopes: ["notes:read"],
    extra: { userId: ownerId, roles: ["editor"], permissions: [] },
  };
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => send(message, { ...options, authInfo });
  await server.connect(serverTransport);
  const client = new Client({ name: "events-contract-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return { client, server, store, serverMessages };
};

test("MCP Events está apagado por defecto", async () => {
  const { client, server, serverMessages } = await connect(false);
  try {
    const initialize = serverMessages.find((message) => (message as { result?: unknown }).result) as
      { result?: { capabilities?: Record<string, unknown> } } | undefined;
    assert.equal(initialize?.result?.capabilities?.events, undefined);
    await assert.rejects(client.request(request("events/list"), responseSchema));
  } finally {
    await client.close();
    await server.close();
    delete process.env.MCP_EVENTS_ENABLED;
  }
});

test("lista, verifica y guarda suscripciones por dueño, y no revela el secreto", async () => {
  const secret = `whsec_${Buffer.alloc(24, 7).toString("base64")}`;
  let verified = 0;
  const { client, server, store, serverMessages } = await connect(true, "owner-a", async (url, suppliedSecret) => {
    assert.equal(url, "https://callback.example.test/events");
    assert.equal(suppliedSecret, secret);
    verified += 1;
  });
  try {
    const initialize = serverMessages.find((message) => (message as { result?: unknown }).result) as
      { result?: { capabilities?: Record<string, unknown> } } | undefined;
    assert.deepEqual(initialize?.result?.capabilities?.events, {});
    const listing = await client.request(request("events/list"), responseSchema);
    assert.equal(listing.events?.[0] && (listing.events[0] as { name: string }).name, "publication.ready_for_review");
    const created = await client.request(
      request("events/subscribe", {
        name: "publication.ready_for_review",
        arguments: {},
        delivery: { mode: "webhook", url: "https://callback.example.test/events", secret },
        cursor: null,
      }),
      responseSchema,
    );
    assert.equal(verified, 1);
    assert.ok(created.id);
    assert.equal(JSON.stringify(created).includes(secret), false);
    const stored = await store.getEventSubscription("owner-a", created.id!);
    assert.equal(stored?.secret, secret);

    const other = await connect(true, "owner-b");
    try {
      const result = await other.client.request(request("events/unsubscribe", { id: created.id! }), responseSchema);
      assert.equal(result.unsubscribed, false);
    } finally {
      await other.client.close();
      await other.server.close();
    }
    const removed = await client.request(request("events/unsubscribe", { id: created.id! }), responseSchema);
    assert.equal(removed.unsubscribed, true);
  } finally {
    await client.close();
    await server.close();
    delete process.env.MCP_EVENTS_ENABLED;
  }
});

test("rechaza clave inválida y no persiste destino sin challenge satisfactorio", async () => {
  const { client, server, store } = await connect(true, "owner-a", async () => {
    throw new Error("challenge_failed");
  });
  try {
    await assert.rejects(
      client.request(
        request("events/subscribe", {
          name: "publication.ready_for_review",
          arguments: {},
          delivery: { mode: "webhook", url: "https://callback.example.test/events", secret: "bad" },
        }),
        responseSchema,
      ),
    );
    assert.equal(await store.getEventSubscription("owner-a", "any-id"), undefined);
    const validSecret = `whsec_${Buffer.alloc(24, 1).toString("base64")}`;
    await assert.rejects(
      client.request(
        request("events/subscribe", {
          name: "publication.ready_for_review",
          arguments: {},
          delivery: {
            mode: "webhook",
            url: "https://callback.example.test/events",
            secret: validSecret,
          },
        }),
        responseSchema,
      ),
    );
    const id = subscriptionIdentity(
      "owner-a",
      "https://callback.example.test/events",
      "publication.ready_for_review",
      {},
    );
    assert.equal(await store.getEventSubscription("owner-a", id), undefined);
  } finally {
    await client.close();
    await server.close();
    delete process.env.MCP_EVENTS_ENABLED;
  }
});

test("firma la entrega Standard Webhooks sobre los bytes exactos y bloquea redirecciones", async () => {
  const key = Buffer.alloc(24, 9);
  const secret = `whsec_${key.toString("base64")}`;
  let observed: { body: string; headers: Record<string, string> } | undefined;
  const event = {
    eventId: "evt_fixture_revision_1",
    name: "publication.ready_for_review" as const,
    timestamp: "2026-12-18T10:00:00.000Z",
    data: { publicationId: "fixture-only", revision: "ab".repeat(32) },
    cursor: null,
  };
  const accepted = await sendWebhookEvent(
    { id: "sub_fixture", callbackUrl: "https://receiver.example.test/events", secret },
    event,
    async (url, body, headers) => {
      assert.equal(url, "https://receiver.example.test/events");
      observed = { body, headers };
      return { status: 202, body: "" };
    },
  );
  assert.deepEqual(accepted, { accepted: true, status: 202 });
  assert.equal(observed?.headers["webhook-id"], event.eventId);
  assert.equal(observed?.headers["X-MCP-Subscription-Id"], "sub_fixture");
  const signature = observed!.headers["webhook-signature"]!.slice(3);
  const expected = Buffer.from(
    (await import("node:crypto"))
      .createHmac("sha256", key)
      .update(`${event.eventId}.${observed!.headers["webhook-timestamp"]}.${observed!.body}`)
      .digest("base64"),
    "base64",
  );
  assert.deepEqual(Buffer.from(signature, "base64"), expected);
  await assert.rejects(
    sendWebhookEvent(
      { id: "sub_fixture", callbackUrl: "https://receiver.example.test/events", secret },
      event,
      async () => ({ status: 302, body: "" }),
    ),
    /callback_redirect_blocked/,
  );
});

test("firma el challenge y rechaza callbacks que resuelven a loopback", async () => {
  const secret = `whsec_${Buffer.alloc(24, 3).toString("base64")}`;
  const challenge = signedVerificationChallenge(secret, "sub_fixture");
  assert.equal(challenge.headers["webhook-id"].startsWith("msg_verification_"), true);
  assert.equal(challenge.headers["X-MCP-Subscription-Id"], "sub_fixture");
  await assert.rejects(verifiedCallbackRequest("https://localhost:443/callback", "{}", {}), /callback_not_public/);
});
