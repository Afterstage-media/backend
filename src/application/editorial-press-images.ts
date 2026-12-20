import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import sharp from "sharp";
import { z } from "zod";
import { photoRightsSchema } from "../domain/content/types.js";
import type { EditorialPressImage } from "../infrastructure/integrations/editorial-press-image.js";
import type { ScrapedItem } from "../domain/ai-news/types.js";

const policySchema = z
  .object({
    sourceHosts: z.array(z.string().trim().min(1).max(255)).min(1).max(20),
    imageHosts: z.array(z.string().trim().min(1).max(255)).min(1).max(20),
    license: z.string().trim().min(1).max(80),
    licenseVersion: z.string().trim().min(1).max(40),
    licenseUrl: z
      .string()
      .url()
      .refine((value) => value.startsWith("https://")),
    permissionType: z.enum(["license_terms", "written_permission", "owned_work", "collaborator_release"]),
    termsUrl: z
      .string()
      .url()
      .refine((value) => value.startsWith("https://")),
    allowedUses: z.array(z.enum(["instagram", "commercial", "adaptation", "platform_sublicense"])).min(1),
  })
  .refine((policy) => policy.allowedUses.includes("instagram"), {
    message: "La política debe autorizar el uso en Instagram",
    path: ["allowedUses"],
  });
export type EditorialPressImagePolicy = z.infer<typeof policySchema>;

export const editorialPressImagePolicies = (raw = process.env.EDITORIAL_PRESS_IMAGE_POLICIES_JSON ?? "") => {
  if (!raw.trim()) return [];
  try {
    const parsed = z.array(policySchema).max(20).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
};

const privateIpv4 = (ip: string) => {
  const octets = ip.split(".").map(Number);
  return (
    octets[0] === 10 ||
    octets[0] === 127 ||
    octets[0] === 0 ||
    (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && (octets[1] ?? 0) >= 16 && (octets[1] ?? 0) <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 100 && (octets[1] ?? 0) >= 64 && (octets[1] ?? 0) <= 127) ||
    (octets[0] ?? 0) >= 224
  );
};
export async function assertEditorialPublicUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443"))
    throw new Error("La URL debe usar HTTPS público y no incluir credenciales ni puertos alternativos");
  const addresses = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
  if (
    !addresses.length ||
    addresses.some(({ address }) =>
      isIP(address) === 4
        ? privateIpv4(address)
        : address === "::" ||
          address === "::1" ||
          address.startsWith("::ffff:") ||
          address.startsWith("fc") ||
          address.startsWith("fd") ||
          address.startsWith("fe80:"),
    )
  )
    throw new Error("La URL resuelve a una dirección no pública");
}

const decodeAttribute = (value: string) =>
  value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
const metaContent = (html: string, wanted: string) => {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const key = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    if (key !== wanted.toLowerCase()) continue;
    const content = /content\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (content) return decodeAttribute(content).trim();
  }
  return "";
};
/** Only explicitly labelled official grids with their own credit are candidates. */
export function officialGridImage(html: string): { url: string; credit: string; alt: string } | null {
  const attribute = (tag: string, name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(tag)?.[1] ?? "";
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const alt = decodeAttribute(attribute(tag, "alt"));
    if (!/(?:grilla|lineup|cartel) oficial/i.test(alt)) continue;
    const url = decodeAttribute(attribute(tag, "src"));
    const credit = decodeAttribute(attribute(tag, "data-credit"));
    if (url && credit) return { url, credit, alt };
  }
  return null;
}
const readBounded = async (response: Response, maxBytes: number) => {
  if (!response.body) throw new Error("La respuesta no tiene contenido");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("La respuesta supera el límite editorial");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
};
const parseDomainSet = (values: string[]) =>
  new Set(values.map((value) => value.toLowerCase().replace(/^\.+|\.$/g, "")));

const czRelease = (url: URL) =>
  url.origin === "https://czcomunicacion.com" && /^\/comunicados\/[a-z0-9-]+\/?$/.test(url.pathname);

const driveId = /^[A-Za-z0-9_-]{10,100}$/;
const pressLink = /\b(?:material|kit|dossier)\s+de\s+prensa\b|\b(?:fotos?|afiches?)\s+oficiales\b/i;

export function getCzPressKit(html: string): URL | null {
  const body = /<div\b[^>]*\bitemprop\s*=\s*["']articleBody["'][^>]*>/i.exec(html);
  if (!body) return null;
  const rest = html.slice(body.index + body[0].length);
  let depth = 1;
  let article = "";
  for (const tag of rest.matchAll(/<\/?div\b[^>]*>/gi)) {
    depth += tag[0].startsWith("</") ? -1 : 1;
    if (depth === 0) {
      article = rest.slice(0, tag.index);
      break;
    }
  }
  const links = new Map<string, URL>();
  for (const match of article.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (!pressLink.test(decodeAttribute((match[2] ?? "").replace(/<[^>]+>/g, " ")).replace(/(?:&nbsp;|\s)+/gi, " ")))
      continue;
    try {
      const url = new URL(decodeAttribute(match[1] ?? ""));
      const id = /^\/drive\/folders\/([^/]+)\/?$/.exec(url.pathname)?.[1];
      if (url.origin !== "https://drive.google.com" || url.username || url.password || !id || !driveId.test(id))
        continue;
      url.searchParams.delete("usp");
      const resourceKey = url.searchParams.get("resourcekey");
      url.search = "";
      if (resourceKey && /^[A-Za-z0-9_-]{1,150}$/.test(resourceKey)) url.searchParams.set("resourcekey", resourceKey);
      url.hash = "";
      links.set(id, url);
    } catch {}
  }
  // Never guess between two different press folders.
  return links.size === 1 ? (links.values().next().value ?? null) : null;
}

const driveFileSchema = z.object({
  id: z.string().regex(driveId),
  name: z.string().max(300),
  description: z.string().max(4000).optional(),
  resourceKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,150}$/)
    .optional(),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
});
type DriveImage = z.infer<typeof driveFileSchema>;
const titleTokens = (value: string) =>
  new Set(
    value
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[a-z0-9]{3,}/g) ?? [],
  );
const specificWord = (word: string) =>
  !/^(?:anuncio|presenta|nuevo|nueva|oficial|oficiales|afiche|poster|flyer|portada|tapa|prensa|argentina|gira|tour|foto|imagen|jpg|jpeg|png|webp|vertical|horizontal|final|comunicacion|del|las|los|para|por|una|con|sus|show|shows|nacional|festival|lineup|grilla)$/.test(
    word,
  ) && !/^\d+$/.test(word);
export function selectCzPressImage(
  files: DriveImage[],
  releaseTitle: string,
  draftTitle: string,
): DriveImage | undefined {
  const release = titleTokens(releaseTitle);
  const draft = titleTokens(draftTitle);
  const headlineYears = [...new Set([...release, ...draft])].filter((word) => /^20\d{2}$/.test(word));
  const relevantFiles = files.filter((file) => {
    const words = titleTokens(file.name);
    const namedArtwork = [...words].some((word) =>
      /^(afiche|poster|flyer|portada|tapa|grilla|lineup|artwork)$/.test(word),
    );
    if (!namedArtwork) return false;
    if ([...words].some((word) => /^20\d{2}$/.test(word) && headlineYears.length && !headlineYears.includes(word)))
      return false;
    const nameWords = [...words].filter(specificWord);
    const fromRelease = nameWords.filter((word) => release.has(word));
    // Reject local variants, alternate artists and generic labels unless the announcement identifies them.
    return (
      fromRelease.length >= 2 && fromRelease.some((word) => draft.has(word)) && fromRelease.length === nameWords.length
    );
  });
  return relevantFiles.length === 1 ? relevantFiles[0] : undefined;
}

const requestDrive = (fetcher: typeof fetch, url: URL, key: string, resource?: string) =>
  fetcher(url, {
    headers: { "X-Goog-Api-Key": key, ...(resource ? { "X-Goog-Drive-Resource-Keys": resource } : {}) },
    redirect: "error",
    signal: AbortSignal.timeout(6_000),
  });
async function loadDrivePressImage(fetcher: typeof fetch, kit: URL, key: string, item: ScrapedItem, title: string) {
  const folderId = kit.pathname.split("/").filter(Boolean).at(-1)!;
  const folderKey = kit.searchParams.get("resourcekey");
  const list = new URL("https://www.googleapis.com/drive/v3/files");
  list.search = new URLSearchParams({
    q: `'${folderId}' in parents and trashed = false and (mimeType = 'image/jpeg' or mimeType = 'image/png' or mimeType = 'image/webp')`,
    fields: "nextPageToken,incompleteSearch,files(id,name,description,resourceKey,mimeType)",
    pageSize: "35",
  }).toString();
  const response = await requestDrive(fetcher, list, key, folderKey ? `${folderId}/${folderKey}` : undefined);
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) return null;
  const result = z
    .object({
      nextPageToken: z.string().optional(),
      incompleteSearch: z.boolean().optional(),
      files: z.array(z.unknown()).max(35),
    })
    .safeParse(JSON.parse((await readBounded(response, 110_000)).toString("utf8")));
  if (!result.success || result.data.nextPageToken || result.data.incompleteSearch) return null;
  const files = result.data.files.map((file) => driveFileSchema.safeParse(file));
  const selected = selectCzPressImage(
    files.flatMap((file) => (file.success ? [file.data] : [])),
    item.title,
    title,
  );
  if (!selected) return null;
  const imageUrl =
    `https://drive.google.com/file/d/${selected.id}/view` +
    (selected.resourceKey ? `?resourcekey=${selected.resourceKey}` : "");
  const credit = /^\s*(?:cr[eé]ditos?|credit|fotograf[ií]a|arte)\s*:\s*([^\r\n]{2,180})/im
    .exec(selected.description ?? "")?.[1]
    ?.trim();
  return { imageUrl, credit, selected };
}

export async function discoverEditorialPressVisual(
  items: ScrapedItem[],
  title: string,
  options: {
    policies?: EditorialPressImagePolicy[];
    fetcher?: typeof fetch;
    verifyPublicUrl?: (url: string) => Promise<void>;
    now?: () => Date;
    driveKey?: string;
  } = {},
): Promise<{
  photo: EditorialPressImage | null;
  additionalPhotos?: EditorialPressImage[];
  pressKitUrl?: string;
  suggestedImageUrl?: string;
}> {
  const policies = options.policies ?? editorialPressImagePolicies();
  const driveKey = options.driveKey ?? process.env.EDITORIAL_PRESS_DRIVE_API_KEY;
  const pending: { photo: null; pressKitUrl?: string; suggestedImageUrl?: string } = { photo: null };
  const fetcher = options.fetcher ?? fetch;
  const verifyPublicUrl = options.verifyPublicUrl ?? assertEditorialPublicUrl;
  const photos: EditorialPressImage[] = [];
  const imageHashes = new Set<string>();
  for (const item of items.slice(0, 6)) {
    try {
      const pageUrl = new URL(item.url);
      const policy = policies.find((candidate) =>
        parseDomainSet(candidate.sourceHosts).has(pageUrl.hostname.toLowerCase()),
      );
      if (!policy && !czRelease(pageUrl)) continue;
      await verifyPublicUrl(pageUrl.href);
      const page = await fetcher(pageUrl.href, {
        headers: { "User-Agent": "AfterstageNewsBot/1.0 (+https://afterstage.ar)", Accept: "text/html" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const pageType = (page.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const pageLength = Number(page.headers.get("content-length") ?? 0);
      if (!page.ok || pageType !== "text/html" || pageLength > 1_500_000) continue;
      const html = (await readBounded(page, 1_500_000)).toString("utf8");
      const kit = czRelease(pageUrl) ? getCzPressKit(html) : null;
      if (kit) {
        pending.pressKitUrl ??= kit.href;
        if (!driveKey) continue;
      }
      const drive = kit && driveKey ? await loadDrivePressImage(fetcher, kit, driveKey, item, title) : null;
      if (drive) pending.suggestedImageUrl ??= drive.imageUrl;
      if (kit && !drive) continue;
      if (!policy) continue;
      const rawImageUrl = drive?.imageUrl || metaContent(html, "og:image");
      const credit = drive ? drive.credit : metaContent(html, "og:image:credit");
      if (!rawImageUrl || !credit) continue;
      const imageUrl = new URL(rawImageUrl, pageUrl).href;
      const imageHost = new URL(imageUrl).hostname.toLowerCase();
      if (!parseDomainSet(policy.imageHosts).has(imageHost)) continue;
      if (drive && !policy.allowedUses.includes("adaptation")) continue;
      await verifyPublicUrl(imageUrl);
      const image =
        drive && driveKey
          ? await requestDrive(
              fetcher,
              new URL(`https://www.googleapis.com/drive/v3/files/${drive.selected.id}?alt=media`),
              driveKey,
              drive.selected.resourceKey ? `${drive.selected.id}/${drive.selected.resourceKey}` : undefined,
            )
          : await fetcher(imageUrl, {
              headers: {
                "User-Agent": "AfterstageNewsBot/1.0 (+https://afterstage.ar)",
                Accept: "image/jpeg,image/png,image/webp",
              },
              redirect: "error",
              signal: AbortSignal.timeout(10_000),
            });
      const mime = (image.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const length = Number(image.headers.get("content-length") ?? 0);
      if (!image.ok || !["image/jpeg", "image/png", "image/webp"].includes(mime) || length > 8 * 1024 * 1024) continue;
      const buffer = await readBounded(image, 8 * 1024 * 1024);
      const metadata = await sharp(buffer, { animated: false }).metadata();
      if (
        !metadata.width ||
        !metadata.height ||
        Math.min(metadata.width, metadata.height) < 480 ||
        (metadata.pages ?? 1) > 1
      )
        continue;
      const altText = (!drive && metaContent(html, "og:image:alt")) || `Imagen de prensa vinculada a: ${item.title}`;
      const photoRights = photoRightsSchema.parse({
        sourceUrl: imageUrl,
        creator: credit.slice(0, 180),
        license: policy.license,
        licenseVersion: policy.licenseVersion,
        licenseUrl: policy.licenseUrl,
        permissionType: policy.permissionType,
        termsUrl: policy.termsUrl,
        evidenceUrl: pageUrl.href,
        evidenceCheckedAt: (options.now ?? (() => new Date()))().toISOString(),
        allowedUses: policy.allowedUses,
        subjectContext: title.slice(0, 300) || item.title.slice(0, 300),
        contextType: "artist_or_subject",
        documentaryPhotograph: false,
      });
      const digest = createHash("sha256").update(buffer).digest("hex");
      if (!imageHashes.has(digest)) {
        imageHashes.add(digest);
        photos.push({
          buffer,
          sourcePageUrl: pageUrl.href,
          imageUrl,
          altText: altText.slice(0, 500),
          credit,
          photoRights,
        });
      }
      if (photos.length === 1 && czRelease(pageUrl)) {
        const grid = officialGridImage(html);
        if (grid) {
          try {
            const url = new URL(grid.url, pageUrl);
            if (
              parseDomainSet(policy.imageHosts).has(url.hostname.toLowerCase()) &&
              url.href !== imageUrl &&
              policy.allowedUses.includes("adaptation")
            ) {
              await verifyPublicUrl(url.href);
              const response = await fetcher(url.href, {
                headers: {
                  "User-Agent": "AfterstageNewsBot/1.0 (+https://afterstage.ar)",
                  Accept: "image/jpeg,image/png,image/webp",
                },
                redirect: "error",
                signal: AbortSignal.timeout(10_000),
              });
              const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.toLowerCase();
              if (
                response.ok &&
                ["image/jpeg", "image/png", "image/webp"].includes(mime) &&
                Number(response.headers.get("content-length") ?? 0) <= 8 * 1024 * 1024
              ) {
                const buffer = await readBounded(response, 8 * 1024 * 1024);
                const meta = await sharp(buffer, { animated: false }).metadata();
                const digest = createHash("sha256").update(buffer).digest("hex");
                if (
                  meta.width &&
                  meta.height &&
                  Math.min(meta.width, meta.height) >= 480 &&
                  (meta.pages ?? 1) === 1 &&
                  !imageHashes.has(digest)
                ) {
                  imageHashes.add(digest);
                  photos.push({
                    buffer,
                    sourcePageUrl: pageUrl.href,
                    imageUrl: url.href,
                    altText: grid.alt.slice(0, 500),
                    credit: grid.credit,
                    photoRights: photoRightsSchema.parse({
                      ...photoRights,
                      sourceUrl: url.href,
                      creator: grid.credit.slice(0, 180),
                    }),
                  });
                }
              }
            }
          } catch {
            /* Keep the verified cover when the grid is unavailable. */
          }
        }
      }
      if (photos.length >= 2) break;
    } catch {
      // An unavailable or malformed source is not a reason to use an unverified image.
    }
  }
  return {
    ...pending,
    photo: photos[0] ?? null,
    ...(photos.length > 1 ? { additionalPhotos: photos.slice(1) } : {}),
  };
}

export async function findEditorialPressImage(
  ...args: Parameters<typeof discoverEditorialPressVisual>
): Promise<EditorialPressImage | null> {
  return (await discoverEditorialPressVisual(...args)).photo;
}
