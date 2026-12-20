import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ContentStore } from "./content-store.js";
import { contentInputSchema } from "../../domain/content/types.js";

test("crea, persiste y actualiza una nota", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ContentStore(directory);
  const created = await store.create(contentInputSchema.parse({ title: "Una fecha bajo tierra" }));

  assert.equal(created.slug, "una-fecha-bajo-tierra");
  assert.equal((await store.list()).length, 1);

  const updated = await store.update(created.id, {
    status: "review",
    summary: "Crónica de una noche independiente.",
  });
  assert.equal(updated?.status, "review");
  assert.equal((await new ContentStore(directory).get(created.id))?.summary, "Crónica de una noche independiente.");
});

test("serializa escrituras concurrentes sin perder contenido", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const stores = [new ContentStore(directory), new ContentStore(directory)];
  await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      stores[index % 2]!.create(contentInputSchema.parse({ title: `Nota ${index}` })),
    ),
  );
  assert.equal((await stores[0]!.list()).length, 8);
});

test("persiste una sola notificación por revisión de preview editorial elegible", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-events-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ContentStore(directory);
  const created = await store.create(
    contentInputSchema.parse({
      title: "Novedad musical",
      status: "draft",
      channels: ["instagram"],
      instagramCopy: "Copy rioplatense de revisión",
      socialTemplateId: "template-1",
      socialTemplateVersion: 1,
      socialTemplateData: { headline: "Novedad" },
    }),
  );
  const preview = {
    assets: [
      {
        id: "asset-1",
        url: "https://media.example/preview.jpg",
        localPath: "",
        mediaType: "image" as const,
        altText: "Preview fiel",
        credit: "Afterstage",
      },
    ],
    socialRenderedAt: "2026-12-18T12:00:00.000Z",
  };

  const withoutVisual = await store.update(created.id, { instagramCopy: "Copy rioplatense de revisión" });
  assert.equal(withoutVisual?.publicationEvents?.length ?? 0, 0);
  const ready = await store.update(created.id, preview);
  assert.equal(ready?.publicationEvents?.length, 1);
  assert.equal(ready?.publicationEvents?.[0]?.name, "publication.ready_for_review");
  assert.deepEqual(ready?.publicationEvents?.[0]?.data, {
    publicationId: created.id,
    revision: ready?.publicationEvents?.[0]?.revision,
  });

  const repeated = await store.update(created.id, preview);
  assert.equal(repeated?.publicationEvents?.length, 1);
  const revised = await store.update(created.id, { instagramCopy: "Una revisión sustancial de la novedad" });
  assert.equal(revised?.publicationEvents?.length, 2);
  assert.notEqual(revised?.publicationEvents?.[0]?.id, revised?.publicationEvents?.[1]?.id);
  assert.equal((await new ContentStore(directory).get(created.id))?.publicationEvents?.length, 2);
});

test("conserva observaciones concurrentes y deduplica la cuenta por hora", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "afterstage-growth-store-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const stores = [new ContentStore(directory), new ContentStore(directory)];
  const post = await stores[0]!.create(contentInputSchema.parse({ title: "Observaciones" }));
  await stores[0]!.update(post.id, { remoteIds: { instagram: "media" } });
  const publishedAt = "2026-12-19T00:00:00.000Z";
  const metrics = {
    likes: 0,
    comments: 0,
    saves: 0,
    shares: 0,
    reach: 10,
    impressions: 0,
    plays: 0,
    totalInteractions: 0,
    observed: ["reach" as const],
    fetchedAt: "2026-12-19T02:00:00.000Z",
  };
  await Promise.all(
    stores.map((store, index) =>
      store.recordInstagramMetrics(post.id, {
        mediaId: "media",
        publishedAt,
        metrics: { ...metrics, fetchedAt: `2026-12-19T0${index + 2}:00:00.000Z` },
      }),
    ),
  );
  assert.equal((await stores[0]!.get(post.id))!.instagramMetricObservations!.length, 2);
  assert.equal(await stores[0]!.recordInstagramMetrics(post.id, { mediaId: "other", publishedAt, metrics }), false);
  await Promise.all(
    stores.map((store) =>
      store.recordInstagramAccount({
        accountId: "account",
        followers: 10,
        fetchedAt: "2026-12-19T02:30:00.000Z",
      }),
    ),
  );
  assert.equal((await stores[0]!.instagramAccounts()).length, 1);
});
