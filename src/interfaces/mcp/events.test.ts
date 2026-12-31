import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ContentManager } from "../../application/content-manager.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import { PressManager } from "../../application/press-manager.js";
import { dispatchPendingMcpEvents } from "../../application/mcp-event-dispatcher.js";
import { ContentStore } from "../../infrastructure/persistence/content-store.js";
import { contentInputSchema } from "../../domain/content/types.js";
import { MemoryMcpOAuthStore } from "./oauth.js";
import { createRemoteMcpServer } from "./remote.js";
import {
  sendWebhookEvent,
  signedVerificationChallenge,
  subscriptionIdentity,
  verifiedCallbackRequest,
  withDeadline,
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
  manager = new ContentManager(),
) => {
  if (eventFlag) process.env.MCP_EVENTS_ENABLED = "true";
  else delete process.env.MCP_EVENTS_ENABLED;
  const store = new MemoryMcpOAuthStore();
  const server = createRemoteMcpServer(
    manager,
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
  return { client, server, store, serverMessages, manager };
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

test("aplica un deadline total y aborta resolución lenta antes de iniciar el request", async () => {
  let releaseLookup: ((records: Array<{ address: string; family: 4 | 6 }>) => void) | undefined;
  const started = Date.now();
  await assert.rejects(
    verifiedCallbackRequest(
      "https://receiver.example.test/events",
      "{}",
      {},
      20,
      () => new Promise((resolve) => (releaseLookup = resolve)),
    ),
    /callback_timeout/,
  );
  assert.ok(Date.now() - started < 500, "el deadline incluye la fase DNS");
  let timeoutClosed = false;
  await assert.rejects(
    withDeadline(
      () => new Promise(() => {}),
      20,
      () => (timeoutClosed = true),
    ),
    /callback_timeout/,
  );
  assert.equal(timeoutClosed, true, "el timeout dispara el cierre del request en curso");
  releaseLookup?.([{ address: "127.0.0.1", family: 4 }]);
});

test("reclama un envío con lease único y cierra el claim agotado tras una caída", async () => {
  const store = new MemoryMcpOAuthStore();
  let at = new Date("2026-12-18T12:00:00.000Z");
  await store.ensureEventDelivery({
    id: "delivery-fixture",
    eventId: "event-fixture",
    publicationId: "publication-fixture",
    revision: "revision-fixture",
    subscriptionId: "subscription-fixture",
    status: "pending",
    attempts: 0,
    nextAttemptAt: at.toISOString(),
  });
  const first = await store.claimEventDelivery("delivery-fixture", "lease-1", at.toISOString(), 1000, 5);
  assert.equal(first?.attempts, 1);
  assert.equal(
    await store.claimEventDelivery("delivery-fixture", "racing-lease", at.toISOString(), 1000, 5),
    undefined,
  );
  for (let attempt = 2; attempt <= 5; attempt += 1) {
    at = new Date(at.getTime() + 1001);
    const claim = await store.claimEventDelivery("delivery-fixture", `lease-${attempt}`, at.toISOString(), 1000, 5);
    assert.equal(claim?.attempts, attempt);
  }
  at = new Date(at.getTime() + 1001);
  assert.equal(await store.expireExhaustedEventDeliveries(at.toISOString(), 5), 1);
  assert.equal(
    await store.claimEventDelivery("delivery-fixture", "after-exhaustion", at.toISOString(), 1000, 5),
    undefined,
  );
});

test("recorre descubrimiento, challenge, borrador, entrega con lease/retry, revisión y baja", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-mcp-events-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const secret = `whsec_${Buffer.alloc(24, 5).toString("base64")}`;
  const { client, server, store } = await connect(true, "owner-e2e", async () => {}, manager);
  try {
    const available = await client.request(request("events/list"), responseSchema);
    assert.equal((available.events?.[0] as { name: string }).name, "publication.ready_for_review");
    const subscriptionResult = await client.request(
      request("events/subscribe", {
        name: "publication.ready_for_review",
        arguments: {},
        delivery: { mode: "webhook", url: "https://receiver.example.test/notify", secret },
      }),
      responseSchema,
    );
    const subscriptionId = subscriptionResult.id!;
    const created = await manager.store.create(
      contentInputSchema.parse({
        title: "Fixture aislado",
        status: "draft",
        channels: ["instagram"],
        instagramCopy: "Copy de fixture",
        socialTemplateId: "fixture-template",
        socialTemplateVersion: 1,
        socialTemplateData: { headline: "Fixture" },
      }),
    );
    const renderedAt = new Date().toISOString();
    const ready = await manager.store.update(created.id, {
      assets: [
        {
          id: "fixture-asset",
          url: "https://media.example.test/fixture.jpg",
          localPath: "",
          mediaType: "image",
          altText: "Imagen de fixture",
          credit: "Fixture",
        },
      ],
      socialRenderedAt: renderedAt,
    });
    const originalEvent = ready?.publicationEvents?.[0];
    assert.ok(originalEvent);
    let fixedNow = new Date(Date.now() + 1000);
    let sendCount = 0;
    const headersSeen: Array<Record<string, string>> = [];
    const firstDelivery = await Promise.all([
      dispatchPendingMcpEvents(manager.store, store, {
        now: () => fixedNow,
        transport: async (_url, body, headers) => {
          sendCount += 1;
          headersSeen.push(headers);
          assert.equal(JSON.parse(body).eventId, originalEvent.id);
          return { status: 503, body: "" };
        },
      }),
      dispatchPendingMcpEvents(manager.store, store, {
        now: () => fixedNow,
        transport: async (_url, _body, headers) => {
          sendCount += 1;
          headersSeen.push(headers);
          return { status: 204, body: "" };
        },
      }),
    ]);
    assert.equal(sendCount, 1, "el lease impide doble envío concurrente");
    const firstRetried = firstDelivery.reduce((sum, result) => sum + (result.status === "ran" ? result.retried : 0), 0);
    const firstDelivered = firstDelivery.reduce(
      (sum, result) => sum + (result.status === "ran" ? result.delivered : 0),
      0,
    );
    assert.equal(firstRetried + firstDelivered, 1, JSON.stringify(firstDelivery));
    assert.equal(headersSeen[0]?.["webhook-id"], originalEvent.id);

    if (firstRetried) {
      fixedNow = new Date(fixedNow.getTime() + 61_000);
      const retry = await dispatchPendingMcpEvents(manager.store, store, {
        now: () => fixedNow,
        transport: async (_url, body, headers) => {
          sendCount += 1;
          headersSeen.push(headers);
          assert.equal(JSON.parse(body).eventId, originalEvent.id);
          return { status: 202, body: "" };
        },
      });
      assert.equal(retry.status, "ran");
      assert.equal(retry.delivered, 1);
      assert.equal(
        headersSeen.at(-1)?.["webhook-id"],
        headersSeen[0]?.["webhook-id"],
        "reintenta con el mismo webhook-id",
      );
      await dispatchPendingMcpEvents(manager.store, store, {
        now: () => fixedNow,
        transport: async () => {
          sendCount += 1;
          return { status: 204, body: "" };
        },
      });
    }

    const edited = await manager.store.update(created.id, { instagramCopy: "Revisión actualizada de fixture" });
    const revisedEvent = edited?.publicationEvents?.find((event) => event.id !== originalEvent.id);
    assert.ok(revisedEvent);
    const staleDraft = await manager.store.create(
      contentInputSchema.parse({
        title: "Fixture obsoleto",
        status: "draft",
        channels: ["instagram"],
        instagramCopy: "Versión inicial",
        socialTemplateId: "fixture-template",
        socialTemplateVersion: 1,
        socialTemplateData: { headline: "Versión inicial" },
      }),
    );
    const staleReady = await manager.store.update(staleDraft.id, {
      assets: [
        {
          id: "fixture-stale-asset",
          url: "https://media.example.test/fixture-stale.jpg",
          localPath: "",
          mediaType: "image",
          altText: "Imagen de fixture",
          credit: "Fixture",
        },
      ],
      socialRenderedAt: new Date().toISOString(),
    });
    const staleEvent = staleReady?.publicationEvents?.[0];
    assert.ok(staleEvent);
    const staleCurrent = await manager.store.update(staleDraft.id, {
      instagramCopy: "Versión corregida antes del envío",
    });
    const staleReplacement = staleCurrent?.publicationEvents?.find((event) => event.id !== staleEvent.id);
    assert.ok(staleReplacement);
    fixedNow = new Date(fixedNow.getTime() + 1000);
    const revisionsSent: string[] = [];
    const claimTimes: string[] = [];
    const originalClaim = store.claimEventDelivery.bind(store);
    store.claimEventDelivery = async (id, token, at, lease, max) => {
      claimTimes.push(at);
      return originalClaim(id, token, at, lease, max);
    };
    let delayedOnce = false;
    const revisionResult = await dispatchPendingMcpEvents(manager.store, store, {
      now: () => fixedNow,
      transport: async (_url, body) => {
        revisionsSent.push(JSON.parse(body).data.revision);
        if (!delayedOnce) {
          delayedOnce = true;
          fixedNow = new Date(fixedNow.getTime() + 35_000);
        }
        return { status: 204, body: "" };
      },
    });
    assert.deepEqual(
      revisionsSent.sort(),
      [revisedEvent.revision, staleReplacement.revision].sort(),
      "solo se envían revisiones actuales",
    );
    assert.equal(revisionResult.status, "ran");
    if (revisionResult.status !== "ran") throw new Error("dispatcher disabled during test");
    assert.equal(revisionResult.obsolete, 1);
    assert.ok(
      claimTimes.some((at, index) => index > 0 && Date.parse(at) - Date.parse(claimTimes[index - 1]!) >= 30_000),
      "un barrido largo crea el siguiente lease con la hora actual",
    );

    const exhaustedDraft = await manager.store.create(
      contentInputSchema.parse({
        title: "Fixture con reintentos acotados",
        status: "draft",
        channels: ["instagram"],
        instagramCopy: "Fixture retry",
        socialTemplateId: "fixture-template",
        socialTemplateVersion: 1,
        socialTemplateData: { headline: "Fixture retry" },
      }),
    );
    await manager.store.update(exhaustedDraft.id, {
      assets: [
        {
          id: "fixture-retry-asset",
          url: "https://media.example.test/fixture-retry.jpg",
          localPath: "",
          mediaType: "image",
          altText: "Imagen de fixture",
          credit: "Fixture",
        },
      ],
      socialRenderedAt: new Date().toISOString(),
    });
    let failedAttempts = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      fixedNow = new Date(fixedNow.getTime() + 2 * 60 * 60 * 1000);
      await dispatchPendingMcpEvents(manager.store, store, {
        now: () => fixedNow,
        transport: async () => {
          failedAttempts += 1;
          return { status: 503, body: "" };
        },
      });
    }
    assert.equal(failedAttempts, 5);
    await dispatchPendingMcpEvents(manager.store, store, {
      now: () => new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000),
      transport: async () => {
        failedAttempts += 1;
        return { status: 204, body: "" };
      },
    });
    assert.equal(failedAttempts, 5, "se detiene tras el máximo de intentos");

    await client.request(request("events/unsubscribe", { id: subscriptionId }), responseSchema);
    const next = await manager.store.update(created.id, { instagramCopy: "Otra revisión tras la baja" });
    assert.ok(next?.publicationEvents?.length);
    const afterUnsubscribe = await dispatchPendingMcpEvents(manager.store, store, {
      now: () => new Date(fixedNow.getTime() + 1000),
      transport: async () => {
        sendCount += 1;
        return { status: 204, body: "" };
      },
    });
    assert.deepEqual(afterUnsubscribe, { status: "ran", delivered: 0, retried: 0, obsolete: 0 });
    const disabled = await dispatchPendingMcpEvents(manager.store, store, {
      enabled: false,
      now: () => new Date(fixedNow.getTime() + 1000),
      transport: async () => {
        sendCount += 1;
        return { status: 204, body: "" };
      },
    });
    assert.deepEqual(disabled, { status: "disabled" });
    assert.equal(sendCount, firstRetried ? 2 : 1);
  } finally {
    await client.close();
    await server.close();
    delete process.env.MCP_EVENTS_ENABLED;
  }
});

test("un barrido lento vuelve a consultar la expiración antes del siguiente claim", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-events-expiry-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new ContentManager(new ContentStore(directory));
  const secret = `whsec_${Buffer.alloc(24, 6).toString("base64")}`;
  const { client, server, store } = await connect(true, "owner-expiry", async () => {}, manager);
  try {
    const subscribed = await client.request(
      request("events/subscribe", {
        name: "publication.ready_for_review",
        arguments: {},
        delivery: { mode: "webhook", url: "https://receiver.example.test/expiry", secret },
      }),
      responseSchema,
    );
    const subscription = await store.getEventSubscription("owner-expiry", subscribed.id!);
    assert.ok(subscription);
    const start = new Date(Date.now() + 1000);
    await store.putEventSubscription({ ...subscription, expiresAt: new Date(start.getTime() + 15_000).toISOString() });

    for (const [index, title] of ["Fixture expiración A", "Fixture expiración B"].entries()) {
      const item = await manager.store.create(
        contentInputSchema.parse({
          title,
          status: "draft",
          channels: ["instagram"],
          instagramCopy: `Copy ${index}`,
          socialTemplateId: "fixture-template",
          socialTemplateVersion: 1,
          socialTemplateData: { headline: title },
        }),
      );
      await manager.store.update(item.id, {
        assets: [
          {
            id: `expiry-asset-${index}`,
            url: `https://media.example.test/expiry-${index}.jpg`,
            localPath: "",
            mediaType: "image",
            altText: title,
            credit: "Fixture",
          },
        ],
        socialRenderedAt: new Date().toISOString(),
      });
    }

    let currentTime = start;
    let claims = 0;
    let sends = 0;
    const originalClaim = store.claimEventDelivery.bind(store);
    store.claimEventDelivery = async (id, token, at, lease, max) => {
      claims += 1;
      return originalClaim(id, token, at, lease, max);
    };
    const result = await dispatchPendingMcpEvents(manager.store, store, {
      now: () => currentTime,
      transport: async () => {
        sends += 1;
        currentTime = new Date(start.getTime() + 20_000);
        return { status: 204, body: "" };
      },
    });
    assert.equal(result.status, "ran");
    assert.equal(sends, 1);
    assert.equal(claims, 1, "no inicia un nuevo envío después de expirar la suscripción durante el barrido");
  } finally {
    await client.close();
    await server.close();
    delete process.env.MCP_EVENTS_ENABLED;
  }
});
