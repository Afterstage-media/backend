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

export async function findEditorialPressImage(
  items: ScrapedItem[],
  title: string,
  options: {
    policies?: EditorialPressImagePolicy[];
    fetcher?: typeof fetch;
    verifyPublicUrl?: (url: string) => Promise<void>;
    now?: () => Date;
  } = {},
): Promise<EditorialPressImage | null> {
  const policies = options.policies ?? editorialPressImagePolicies();
  if (!policies.length) return null;
  const fetcher = options.fetcher ?? fetch;
  const verifyPublicUrl = options.verifyPublicUrl ?? assertEditorialPublicUrl;
  for (const item of items) {
    try {
      const pageUrl = new URL(item.url);
      const policy = policies.find((candidate) =>
        parseDomainSet(candidate.sourceHosts).has(pageUrl.hostname.toLowerCase()),
      );
      if (!policy) continue;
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
      const rawImageUrl = metaContent(html, "og:image");
      const credit = metaContent(html, "og:image:credit");
      if (!rawImageUrl || !credit) continue;
      const imageUrl = new URL(rawImageUrl, pageUrl).href;
      const imageHost = new URL(imageUrl).hostname.toLowerCase();
      if (!parseDomainSet(policy.imageHosts).has(imageHost)) continue;
      await verifyPublicUrl(imageUrl);
      const image = await fetcher(imageUrl, {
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
      const altText = metaContent(html, "og:image:alt") || `Imagen de prensa vinculada a: ${item.title}`;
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
      return { buffer, sourcePageUrl: pageUrl.href, imageUrl, altText: altText.slice(0, 500), credit, photoRights };
    } catch {
      // An unavailable or malformed source is not a reason to use an unverified image.
    }
  }
  return null;
}
