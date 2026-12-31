import test from "node:test";
import assert from "node:assert/strict";
import { InstagramDeleteError, MetaPublisher } from "./meta.js";

const item = (patch: Record<string, unknown> = {}) =>
  ({
    id: "id",
    slug: "nota",
    createdAt: "",
    updatedAt: "",
    publishedAt: null,
    remoteIds: {},
    lastError: null,
    attempts: 0,
    nextAttemptAt: null,
    containerId: null,
    publishedMediaId: null,
    type: "post",
    title: "Título",
    summary: "Resumen",
    body: "",
    status: "approved",
    channels: ["instagram"],
    assets: [
      {
        id: "foto",
        url: "https://example.com/foto.jpg",
        localPath: "",
        mediaType: "image",
        altText: "",
        credit: "",
      },
    ],
    instagramCopy: "Copy",
    facebookCopy: "",
    tags: [],
    scheduledAt: null,
    notes: "",
    ...patch,
  }) as any;

test("simula Meta sin credenciales ni requests externos", async () => {
  const result = await new MetaPublisher().publish(item(), true);
  assert.equal(result.instagram, "dry-run-id");
});

test("elimina solo el media parent con conexión Facebook Login y confirma deleted_id", async () => {
  const previous = globalThis.fetch;
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return calls.length === 1
      ? new Response(
          JSON.stringify({ id: "parent-1", owner: "facebook-context-account-1", media_type: "CAROUSEL_ALBUM" }),
        )
      : new Response(JSON.stringify({ success: true, deleted_id: "parent-1" }));
  }) as typeof fetch;
  const connection = {
    getDefault: async () => ({
      accountId: "account-1",
      username: "afterstageok",
      accessToken: "fixture-token",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      apiHost: "facebook" as const,
      accessTokenType: "facebook_user" as const,
    }),
    getDeletionAuthorization: async () => ({
      accountId: "account-1",
      providerAccountId: "facebook-context-account-1",
      username: "afterstageok",
      facebookUserId: "owner-1",
      accessToken: "fixture-token",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      authorizedByUserId: "owner-1",
      authorizedAt: "2026-12-27T15:00:00.000Z",
    }),
  };
  try {
    const result = await new MetaPublisher(undefined, connection as any).deleteInstagramMedia("parent-1");
    assert.deepEqual(result, { status: "deleted", mediaId: "parent-1" });
    assert.equal(calls[0]?.method, "GET");
    assert.equal(calls[1]?.method, "DELETE");
    assert.match(calls[1]!.url, /graph\.facebook\.com\/v24\.0\/parent-1/);
  } finally {
    globalThis.fetch = previous;
  }
});

test("rechaza conexión Instagram Login sin intentar borrar", async () => {
  const publisher = new MetaPublisher(undefined, {
    getDefault: async () => ({
      accountId: "a",
      username: "x",
      accessToken: "secret",
      expiresAt: null,
      scopes: ["instagram_business_basic"],
      apiHost: "instagram",
    }),
  } as any);
  assert.deepEqual(await publisher.deleteInstagramMedia("parent-1"), {
    status: "unsupported_connection",
    reason: "Falta la autorización de eliminación consentida con Facebook Login para esta cuenta.",
  });
});

test("rechaza el token de página del OAuth Facebook actual aunque tenga los scopes", async () => {
  const publisher = new MetaPublisher(undefined, {
    getDefault: async () => ({
      accountId: "account-1",
      username: "afterstageok",
      accessToken: "secret",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      apiHost: "facebook",
      accessTokenType: "facebook_page",
    }),
  } as any);
  assert.equal((await publisher.deleteInstagramMedia("parent-1")).status, "unsupported_connection");
});

test("rechaza error remoto sin convertirlo en eliminación confirmada", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ id: "parent-1", owner: "account-1" }))) as typeof fetch;
  const publisher = new MetaPublisher(undefined, {
    getDefault: async () => ({
      accountId: "account-1",
      username: "x",
      accessToken: "secret",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      apiHost: "facebook",
      accessTokenType: "facebook_user",
    }),
    getDeletionAuthorization: async () => ({
      accountId: "account-1",
      username: "x",
      facebookUserId: "owner-1",
      accessToken: "fixture-token",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      authorizedByUserId: "owner-1",
      authorizedAt: "2026-12-27T15:00:00.000Z",
    }),
  } as any);
  try {
    await assert.rejects(() => publisher.deleteInstagramMedia("parent-1"), InstagramDeleteError);
  } finally {
    globalThis.fetch = previous;
  }
});

test("rechaza media de otra cuenta profesional antes de llamar DELETE", async () => {
  const previous = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    calls.push(init?.method ?? "GET");
    return new Response(JSON.stringify({ id: "parent-1", owner: "another-account", media_type: "CAROUSEL_ALBUM" }));
  }) as typeof fetch;
  const publisher = new MetaPublisher(undefined, {
    getDefault: async () => ({ accountId: "account-1" }),
    getDeletionAuthorization: async () => ({
      accountId: "account-1",
      username: "afterstageok",
      facebookUserId: "owner-1",
      accessToken: "fixture-token",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      authorizedByUserId: "owner-1",
      authorizedAt: "2026-12-27T15:00:00.000Z",
    }),
  } as any);
  try {
    await assert.rejects(() => publisher.deleteInstagramMedia("parent-1"), /no pertenece a la cuenta/);
    assert.deepEqual(calls, ["GET"]);
  } finally {
    globalThis.fetch = previous;
  }
});

test("un error Graph de objeto no disponible no se interpreta como ausencia confirmada", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { code: 100, message: "Unsupported get request" } }), {
      status: 400,
    })) as typeof fetch;
  const publisher = new MetaPublisher(undefined, {
    getDefault: async () => ({ accountId: "account-1" }),
    getDeletionAuthorization: async () => ({
      accountId: "account-1",
      username: "x",
      facebookUserId: "owner-1",
      accessToken: "fixture-token",
      expiresAt: null,
      scopes: ["instagram_basic", "instagram_manage_contents", "pages_show_list", "pages_read_engagement"],
      authorizedByUserId: "owner-1",
      authorizedAt: "2026-12-27T15:00:00.000Z",
    }),
  } as any);
  try {
    await assert.rejects(() => publisher.verifyInstagramRemoval("parent-1"), InstagramDeleteError);
  } finally {
    globalThis.fetch = previous;
  }
});

test("envía todos los medios del carrusel por orden de asset y crea el contenedor final", async () => {
  const previous = {
    token: process.env.META_ACCESS_TOKEN,
    account: process.env.META_INSTAGRAM_ACCOUNT_ID,
    fetch: globalThis.fetch,
  };
  process.env.META_ACCESS_TOKEN = "fixture-token";
  process.env.META_INSTAGRAM_ACCOUNT_ID = "fixture-account";
  const calls: Array<{ url: string; body: URLSearchParams }> = [];
  let child = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ url, body });
    if (url.endsWith("/fixture-account/media") && body.get("is_carousel_item") === "true") {
      child += 1;
      return new Response(JSON.stringify({ id: `child-${child}` }), { status: 200 });
    }
    if (url.endsWith("/fixture-account/media") && body.get("media_type") === "CAROUSEL") {
      return new Response(JSON.stringify({ id: "container-1" }), { status: 200 });
    }
    if (url.endsWith("/fixture-account/media_publish")) {
      return new Response(JSON.stringify({ id: "published-1" }), { status: 200 });
    }
    if (url.includes("container-1")) return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
    return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
  }) as typeof fetch;
  const assets = ["cover", "fact-1", "fact-2"].map((name) => ({
    id: name,
    url: `https://afterstage.test/${name}.jpg`,
    localPath: "",
    mediaType: "image",
    altText: `[Plantilla:noticia-musical] ${name}`,
    credit: name === "cover" ? "Foto oficial" : "",
  }));
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => {},
  } as any);
  try {
    const result = await publisher.publish(item({ type: "carousel", socialTemplateId: "template-1", assets }), false);
    assert.equal(result.instagram, "published-1");
    const childCalls = calls.filter(({ body }) => body.get("is_carousel_item") === "true");
    assert.deepEqual(
      childCalls.map(({ body }) => body.get("image_url")),
      assets.map((asset) => asset.url),
    );
    const container = calls.find(({ body }) => body.get("media_type") === "CAROUSEL");
    assert.equal(container?.body.get("children"), "child-1,child-2,child-3");
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.token === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = previous.token;
    if (previous.account === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    else process.env.META_INSTAGRAM_ACCOUNT_ID = previous.account;
  }
});

test("envía a Meta la imagen pública única de una Story renderizada aunque su alt text no tenga marcador de plantilla", async () => {
  const previous = {
    token: process.env.META_ACCESS_TOKEN,
    account: process.env.META_INSTAGRAM_ACCOUNT_ID,
    fetch: globalThis.fetch,
  };
  process.env.META_ACCESS_TOKEN = "fixture-token";
  process.env.META_INSTAGRAM_ACCOUNT_ID = "fixture-account";
  const calls: Array<{ url: string; body: URLSearchParams }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const body = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ url, body });
    if (url.endsWith("/fixture-account/media")) return new Response(JSON.stringify({ id: "story-container" }));
    if (url.includes("/story-container?fields=status_code"))
      return new Response(JSON.stringify({ status_code: "FINISHED" }));
    if (url.endsWith("/fixture-account/media_publish")) return new Response(JSON.stringify({ id: "story-published" }));
    throw new Error(`Unexpected fixture request: ${url}`);
  }) as typeof fetch;
  const renderedUrl = "https://afterstage.ar/media/story-rendered-fixture.png";
  const story = item({
    id: "story-fixture",
    type: "story",
    socialTemplateId: "historia-en-vivo:v1",
    socialRenderedAt: "2026-12-31T13:43:27.350Z",
    assets: [
      {
        id: "rendered-story",
        url: renderedUrl,
        localPath: "story-rendered-fixture.png",
        mediaType: "image",
        altText: "Vista de referencia del recinto; no es una foto del evento.",
        credit: "Crédito de fixture",
        photoRights: { review: { status: "pending" } },
      },
    ],
  });
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => undefined,
  } as any);
  try {
    const result = await publisher.publish(story, false);
    assert.equal(result.instagram, "story-published");
    assert.equal(result.containerId, "story-container");
    assert.equal(calls[0]?.body.get("image_url"), renderedUrl);
    assert.equal(calls[0]?.body.get("media_type"), "STORIES");
    assert.equal(story.assets[0]?.photoRights?.review.status, "pending");
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.token === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = previous.token;
    if (previous.account === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    else process.env.META_INSTAGRAM_ACCOUNT_ID = previous.account;
  }
});

test("publica solo en el sitio sin exigir credenciales de Meta", async () => {
  const oldToken = process.env.META_ACCESS_TOKEN;
  delete process.env.META_ACCESS_TOKEN;
  try {
    const result = await new MetaPublisher().publish(item({ channels: ["website"], assets: [] }), false);
    assert.deepEqual(result, {});
  } finally {
    if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = oldToken;
  }
});

test("valida que Stories y Reels tengan el formato correcto", async () => {
  const publisher = new MetaPublisher();
  await assert.rejects(
    () => publisher.publish(item({ type: "story", assets: [item().assets[0], item().assets[0]] }), true),
    /Stories.*único/,
  );
  await assert.rejects(() => publisher.publish(item({ type: "reel" }), true), /Reels.*video/);
});

test("exige medio para Instagram y credenciales para publicación real", async () => {
  await assert.rejects(() => new MetaPublisher().publish(item({ assets: [] }), true), /al menos una imagen/);
  const oldToken = process.env.META_ACCESS_TOKEN;
  delete process.env.META_ACCESS_TOKEN;
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => undefined,
  } as any);
  await assert.rejects(() => publisher.publish(item(), false), /META_ACCESS_TOKEN/);
  if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
  else process.env.META_ACCESS_TOKEN = oldToken;
});

test("publica título, bajada y cuerpo completo cuando no hay copy manual", async () => {
  const previous = {
    token: process.env.META_ACCESS_TOKEN,
    account: process.env.META_INSTAGRAM_ACCOUNT_ID,
    fetch: globalThis.fetch,
  };
  process.env.META_ACCESS_TOKEN = "token";
  process.env.META_INSTAGRAM_ACCOUNT_ID = "account";
  let caption = "";
  globalThis.fetch = (async (input, init) => {
    if (init?.method === "POST" && String(input).endsWith("/account/media")) {
      caption = new URLSearchParams(String(init.body)).get("caption") ?? "";
      return new Response(JSON.stringify({ id: "container" }), { status: 200 });
    }
    if (init?.method === "POST" && String(input).endsWith("/account/media_publish")) {
      return new Response(JSON.stringify({ id: "published" }), { status: 200 });
    }
    return new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
  }) as typeof fetch;
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => undefined,
  } as any);
  try {
    await publisher.publish(
      item({
        instagramCopy: "",
        title: "Título completo",
        summary: "La bajada completa",
        body: "El cuerpo completo de la nota",
      }),
      false,
    );
    assert.equal(caption, "Título completo\n\nLa bajada completa\n\nEl cuerpo completo de la nota");
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.token === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = previous.token;
    if (previous.account === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    else process.env.META_INSTAGRAM_ACCOUNT_ID = previous.account;
  }
});

test("publica video de Facebook mediante file_url", async () => {
  const oldToken = process.env.META_ACCESS_TOKEN;
  process.env.META_ACCESS_TOKEN = "token";
  const oldPage = process.env.META_PAGE_ID;
  process.env.META_PAGE_ID = "page";
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ id: "facebook-video" }), {
      status: 200,
    })) as typeof fetch;
  const publisher = new MetaPublisher({
    resolveAssets: async (value: any) => value,
    validateAssets: async () => undefined,
  } as any);
  const result = await publisher.publish(
    item({
      channels: ["facebook"],
      assets: [
        {
          id: "v",
          url: "https://example.com/v.mp4",
          localPath: "",
          mediaType: "video",
        },
      ],
    }),
    false,
  );
  assert.equal(result.facebook, "facebook-video");
  globalThis.fetch = oldFetch;
  if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
  else process.env.META_ACCESS_TOKEN = oldToken;
  if (oldPage === undefined) delete process.env.META_PAGE_ID;
  else process.env.META_PAGE_ID = oldPage;
});

test("consulta insights de Instagram y normaliza métricas", async () => {
  const oldToken = process.env.META_ACCESS_TOKEN;
  const oldFetch = globalThis.fetch;
  process.env.META_ACCESS_TOKEN = "token";
  globalThis.fetch = (async (input) => {
    assert.match(String(input), /media-1\/insights/);
    return new Response(
      JSON.stringify({
        data: [
          { name: "likes", values: [{ value: 10 }] },
          { name: "comments", values: [{ value: 2 }] },
          { name: "saved", values: [{ value: 3 }] },
          { name: "shares", values: [{ value: 4 }] },
          { name: "reach", values: [{ value: 100 }] },
          { name: "impressions", values: [{ value: 130 }] },
          { name: "plays", values: [{ value: 7 }] },
          { name: "total_interactions", values: [{ value: 19 }] },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const metrics = await new MetaPublisher().getInstagramMetrics("media-1");
    assert.deepEqual(metrics, {
      likes: 10,
      comments: 2,
      saves: 3,
      shares: 4,
      reach: 100,
      impressions: 130,
      plays: 7,
      totalInteractions: 19,
      observed: ["likes", "comments", "saves", "shares", "reach", "impressions", "plays", "totalInteractions"],
      fetchedAt: metrics.fetchedAt,
    });
  } finally {
    globalThis.fetch = oldFetch;
    if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = oldToken;
  }
});

test("las métricas de Instagram en modo simulación no requieren Meta", async () => {
  const oldToken = process.env.META_ACCESS_TOKEN;
  delete process.env.META_ACCESS_TOKEN;
  try {
    const metrics = await new MetaPublisher().getInstagramMetrics("media-1", true);
    assert.equal(metrics.likes, 0);
    assert.equal(metrics.totalInteractions, 0);
  } finally {
    if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = oldToken;
  }
});

test("propaga errores de Meta al consultar insights", async () => {
  const oldToken = process.env.META_ACCESS_TOKEN;
  const oldFetch = globalThis.fetch;
  process.env.META_ACCESS_TOKEN = "token";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "Permiso insuficiente", code: 10 } }), {
      status: 403,
    })) as typeof fetch;
  try {
    await assert.rejects(() => new MetaPublisher().getInstagramMetrics("media-1"), /No se pudo consultar/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = oldToken;
  }
});

test("lee seguidores sólo cuando Meta devuelve un conteo válido", async () => {
  const oldToken = process.env.META_ACCESS_TOKEN;
  const oldAccount = process.env.META_INSTAGRAM_ACCOUNT_ID;
  const oldFetch = globalThis.fetch;
  process.env.META_ACCESS_TOKEN = "token";
  process.env.META_INSTAGRAM_ACCOUNT_ID = "account";
  try {
    globalThis.fetch = (async (input) => {
      assert.match(String(input), /account\?fields=followers_count/);
      return Response.json({ followers_count: 123 });
    }) as typeof fetch;
    assert.equal((await new MetaPublisher().getInstagramAccountObservation())?.followers, 123);
    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    assert.equal(await new MetaPublisher().getInstagramAccountObservation(), null);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = oldToken;
    if (oldAccount === undefined) delete process.env.META_INSTAGRAM_ACCOUNT_ID;
    else process.env.META_INSTAGRAM_ACCOUNT_ID = oldAccount;
  }
});
