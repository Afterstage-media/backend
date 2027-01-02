import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ContentManager } from "../../application/content-manager.js";
import { ContentStore } from "../../infrastructure/persistence/content-store.js";
import type { MetaPublisher } from "../../infrastructure/integrations/meta.js";
import type { AiWriter } from "../../infrastructure/integrations/ai.js";
import { PressManager } from "../../application/press-manager.js";
import { PressStore } from "../../infrastructure/persistence/press-store.js";
import { DirectoryManager } from "../../application/directory-manager.js";
import { DirectoryStore } from "../../infrastructure/persistence/directory-store.js";
import { createRemoteMcpServer } from "./remote.js";

test("MCP cuenta publicaciones anteriores y programadas, autoriza extras explícitos y serializa carreras", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "afterstage-quota-contract-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  let sends = 0;
  const publisher = {
    publish: async (
      _item: unknown,
      _dry: boolean,
      _container: unknown,
      attempt: () => Promise<void>,
      success: (id: string) => Promise<void>,
    ) => {
      sends++;
      await attempt();
      const id = `fixture-media-${sends}`;
      await success(id);
      return { instagram: id };
    },
  } as unknown as MetaPublisher;
  const store = new ContentStore(dir);
  const manager = new ContentManager(store, {} as AiWriter, publisher);
  const make = async (title: string) => {
    const item = await manager.create({
      title,
      type: "post",
      channels: ["instagram"],
      assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
    });
    await manager.update(item.id, { status: "review" });
    return manager.update(item.id, { status: "approved" });
  };
  const server = createRemoteMcpServer(
    manager,
    new PressManager(new PressStore(dir)),
    new DirectoryManager(new DirectoryStore(dir)),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "fixture",
        clientId: "fixture",
        scopes: ["instagram:publish", "notes:read"],
        extra: { userId: "admin-fixture", roles: ["admin"], permissions: [] },
      },
    });
  await server.connect(serverTransport);
  const client = new Client({ name: "quota-fixture", version: "1" });
  await client.connect(clientTransport);
  context.after(async () => {
    await client.close();
    await server.close();
  });
  const publish = (id: string, extra: Record<string, unknown> = {}) =>
    client.callTool({
      name: "publicar_nota_instagram",
      arguments: { id, confirmManualPublication: true, ...extra },
    });

  const scheduled = await make("Noticia programada");
  await store.update(scheduled.id, { status: "scheduled", scheduledAt: new Date().toISOString() });
  const competing = await make("Noticia que espera");
  assert.equal((await publish(competing.id)).isError, true);
  assert.equal(sends, 0);
  await store.remove(scheduled.id);

  const manual = await make("Publicación manual anterior");
  await store.update(manual.id, {
    status: "published",
    publishedAt: new Date().toISOString(),
    remoteIds: { instagram: "historical-media" },
    instagramPublicationState: "published",
  });
  const second = await make("Segunda noticia distinta");
  assert.equal((await publish(second.id)).isError, true);
  assert.equal(sends, 0);
  assert.equal((await publish(second.id, { confirmExtraPublication: true })).isError, true);
  assert.equal(sends, 0);
  assert.equal(
    (
      await publish(second.id, {
        confirmExtraPublication: true,
        extraReason: "Noticia distinta autorizada por la mesa",
      })
    ).isError,
    undefined,
  );
  assert.equal(sends, 1);
  assert.equal((await publish(second.id)).isError, true);
  assert.equal(sends, 1);
});

test("dos publicaciones distintas compiten por un único cupo desde MCP", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "afterstage-quota-race-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  let sends = 0;
  const publisher = {
    publish: async (
      _item: unknown,
      _dry: boolean,
      _container: unknown,
      attempt: () => Promise<void>,
      success: (id: string) => Promise<void>,
    ) => {
      sends++;
      await attempt();
      await success("race-media");
      return { instagram: "race-media" };
    },
  } as unknown as MetaPublisher;
  const store = new ContentStore(dir);
  const manager = new ContentManager(store, {} as AiWriter, publisher);
  const ids: string[] = [];
  for (const title of ["Primera noticia", "Segunda noticia"]) {
    const item = await manager.create({
      title,
      type: "post",
      channels: ["instagram"],
      assets: [{ id: "asset", url: "https://example.test/image.jpg", altText: "", credit: "" }],
    });
    await manager.update(item.id, { status: "review" });
    await manager.update(item.id, { status: "approved" });
    ids.push(item.id);
  }
  const server = createRemoteMcpServer(
    manager,
    new PressManager(new PressStore(dir)),
    new DirectoryManager(new DirectoryStore(dir)),
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const send = ct.send.bind(ct);
  ct.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "fixture",
        clientId: "fixture",
        scopes: ["instagram:publish", "notes:read"],
        extra: { userId: "admin-fixture", roles: ["admin"], permissions: [] },
      },
    });
  await server.connect(st);
  const client = new Client({ name: "quota-fixture", version: "1" });
  await client.connect(ct);
  context.after(async () => {
    await client.close();
    await server.close();
  });
  const results = await Promise.all(
    ids.map((id) =>
      client.callTool({
        name: "publicar_nota_instagram",
        arguments: { id, confirmManualPublication: true },
      }),
    ),
  );
  assert.equal(results.filter((result) => !result.isError).length, 1);
  assert.equal(sends, 1);
});

test("MCP programa un extra editorial una sola vez y conserva la pauta en auditoría", async (context) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "afterstage-editorial-extra-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const manager = new ContentManager(
    new ContentStore(dir),
    {} as AiWriter,
    { publish: async () => ({}) } as unknown as MetaPublisher,
  );
  const make = async (title: string) => {
    const item = await manager.create({
      title,
      summary: `${title} resumen`,
      body: `${title} con información verificada`,
      instagramCopy: `${title}: guía de temporada para guardar.`,
      source: "Agenda oficial verificada",
      channels: ["instagram"],
      assets: [
        {
          id: `fixture-${title}`,
          url: `https://example.test/${encodeURIComponent(title)}.jpg`,
          altText: "Afiche oficial",
          credit: "Prensa oficial",
        },
      ],
    });
    await manager.update(item.id, { status: "review" });
    return manager.update(item.id, { status: "approved" });
  };
  const original = await make("Agenda fecha festival");
  const extra = await make("Guía festival distinta");
  const server = createRemoteMcpServer(
    manager,
    new PressManager(new PressStore(dir)),
    new DirectoryManager(new DirectoryStore(dir)),
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const send = ct.send.bind(ct);
  ct.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "fixture",
        clientId: "fixture",
        scopes: ["instagram:publish"],
        extra: { userId: "editor-fixture", roles: ["editor"], permissions: ["instagram:publish"] },
      },
    });
  await server.connect(st);
  const client = new Client({ name: "editorial-extra-fixture", version: "1" });
  await client.connect(ct);
  context.after(async () => {
    await client.close();
    await server.close();
  });
  const scheduledAt = new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString();
  const result = await client.callTool({
    name: "programar_extra_editorial_instagram",
    arguments: { id: extra.id, scheduledAt, editorialReason: "Guía de temporada con agenda oficial y valor guardable" },
  });
  if (result.isError) assert.fail(JSON.stringify(result));
  assert.equal(result.isError, undefined);
  const stored = await manager.required(extra.id);
  assert.equal(stored.status, "scheduled");
  assert.equal(stored.instagramDailyExtraMax, 2);
  assert.equal(stored.instagramDailyExtraSpacingHours, 3);
  assert.equal((await manager.required(original.id)).status, "approved");
  assert.equal(
    (
      await client.callTool({
        name: "programar_extra_editorial_instagram",
        arguments: {
          id: extra.id,
          scheduledAt,
          editorialReason: "Guía de temporada con agenda oficial y valor guardable",
        },
      })
    ).isError,
    undefined,
  );
  const concurrentA = await make("Agenda confirmada festival primavera");
  const concurrentB = await make("Guía de salas independiente semanal");
  // Pick a later ART day than the first extra, preserving wall-clock spacing;
  // +36h from now can straddle ART midnight and let both candidates through.
  const raceAt = new Date(Date.parse(scheduledAt) + 24 * 60 * 60 * 1000);
  const [raceOne, raceTwo] = await Promise.all([
    client.callTool({
      name: "programar_extra_editorial_instagram",
      arguments: {
        id: concurrentA.id,
        scheduledAt: raceAt.toISOString(),
        editorialReason: "Agenda verificada con valor para guardar",
      },
    }),
    client.callTool({
      name: "programar_extra_editorial_instagram",
      arguments: {
        id: concurrentB.id,
        scheduledAt: new Date(raceAt.getTime() + 30 * 60 * 1000).toISOString(),
        editorialReason: "Guía informativa de salas con selección editorial",
      },
    }),
  ]);
  assert.equal([raceOne, raceTwo].filter((result) => !result.isError).length, 1);
});
