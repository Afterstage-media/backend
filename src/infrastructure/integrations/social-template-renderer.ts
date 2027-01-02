import sharp from "sharp";
import type { ContentItem } from "../../domain/content/types.js";
import type { SocialTemplate } from "../../domain/content/social-template.js";
import type { EditorialPressImage } from "./editorial-press-image.js";

const xml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[character]!,
  );
const wrap = (value: string, limit: number, maxLines: number) => {
  const words = value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((word) => (word.length > limit ? (word.match(new RegExp(`.{1,${limit}}`, "g")) ?? [word]) : [word]));
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > limit && line) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines - 1), `${lines[maxLines - 1]!.slice(0, Math.max(0, limit - 1))}…`];
};
const svgTextLines = (
  lines: string[],
  x: number,
  y: number,
  fontSize: number,
  lineHeight: number,
  fill: string,
  weight = 700,
) =>
  lines
    .map(
      (line, index) =>
        `<text x="${x}" y="${y + index * lineHeight}" font-family="Arial,sans-serif" font-size="${fontSize}" font-weight="${weight}" fill="${fill}">${xml(line)}</text>`,
    )
    .join("");

const svgText = (
  value: string,
  x: number,
  y: number,
  fontSize: number,
  lineHeight: number,
  fill: string,
  weight = 700,
  limit = 24,
  lines = 5,
) => svgTextLines(wrap(value, limit, lines), x, y, fontSize, lineHeight, fill, weight);

export type FittedTextLayout = {
  lines: string[];
  widths: number[];
  fontSize: number;
  lineHeight: number;
  maxLines: number;
};

export const measureSvgTextWidth = async (value: string, fontSize: number) => {
  if (!value) return 0;
  const width = Math.max(1, Math.ceil(Array.from(value).length * fontSize + fontSize * 2));
  const height = Math.ceil(fontSize * 1.6);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><text x="0" y="${fontSize}" font-family="Arial,sans-serif" font-size="${fontSize}" font-weight="900" fill="#000000">${xml(value)}</text></svg>`;
  const { info } = await sharp(Buffer.from(svg)).trim().png().toBuffer({ resolveWithObject: true });
  return info.width;
};

export const fitTextToBox = async (
  value: string,
  maxWidth: number,
  availableHeight: number,
  initialFontSize: number,
  minFontSize = 48,
): Promise<FittedTextLayout> => {
  const layoutAt = async (fontSize: number): Promise<FittedTextLayout> => {
    const lineHeight = fontSize + 16;
    const maxLines = Math.min(5, Math.max(1, Math.floor((availableHeight - fontSize) / lineHeight) + 1));
    const lines: string[] = [];
    const widths: number[] = [];
    let line = "";
    let lineWidth = 0;
    const pushLine = () => {
      if (!line) return;
      lines.push(line);
      widths.push(lineWidth);
      line = "";
      lineWidth = 0;
    };
    for (const word of value.trim().split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      const candidateWidth = await measureSvgTextWidth(candidate, fontSize);
      if (candidateWidth <= maxWidth) {
        line = candidate;
        lineWidth = candidateWidth;
        continue;
      }
      pushLine();
      let fragment = "";
      let fragmentWidth = 0;
      for (const character of Array.from(word)) {
        const nextFragment = fragment + character;
        const nextWidth = await measureSvgTextWidth(nextFragment, fontSize);
        if (fragment && nextWidth > maxWidth) {
          lines.push(fragment);
          widths.push(fragmentWidth);
          fragment = character;
          fragmentWidth = await measureSvgTextWidth(fragment, fontSize);
        } else {
          fragment = nextFragment;
          fragmentWidth = nextWidth;
        }
      }
      line = fragment;
      lineWidth = fragmentWidth;
    }
    pushLine();
    return { lines, widths, fontSize, lineHeight, maxLines };
  };
  let best = await layoutAt(minFontSize);
  if (best.lines.length > best.maxLines) throw new Error("El titular supera el espacio disponible en la plantilla");
  let low = minFontSize;
  let high = initialFontSize;
  while (low <= high) {
    let candidateFontSize = Math.floor((low + high) / 2);
    candidateFontSize -= candidateFontSize % 2;
    if (candidateFontSize < low) candidateFontSize = low;
    const candidate = await layoutAt(candidateFontSize);
    if (candidate.lines.length <= candidate.maxLines) {
      best = candidate;
      low = candidateFontSize + 2;
    } else high = candidateFontSize - 1;
  }
  return best;
};
const readBounded = async (response: Response, maxBytes: number) => {
  if (!response.body) throw new Error("La foto adjunta no devolvió contenido");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("La foto supera el límite de 8 MiB para generar la plantilla");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
};

export type RenderedTemplateAsset = {
  buffer: Buffer;
  altText: string;
  credit: string;
  photoRights?: EditorialPressImage["photoRights"];
};

export class SocialTemplateRenderer {
  async render(template: SocialTemplate, item: ContentItem, data: Record<string, string>) {
    if (template.artworkSvg) {
      let artwork = template.artworkSvg;
      for (const field of template.fields) {
        const replacement = xml(String(data[field.key] ?? ""));
        artwork = artwork.replaceAll(`{{${field.key}}}`, replacement);
      }
      if (/\{\{[a-zA-Z][a-zA-Z0-9]*\}\}/.test(artwork))
        throw new Error("La plantilla gráfica tiene campos que no se pudieron completar");
      const buffer = await sharp(Buffer.from(artwork)).png().toBuffer();
      return [{ buffer, altText: item.title, credit: item.photographer || "" }];
    }
    const assets: RenderedTemplateAsset[] = [];
    const photos = item.assets.filter(
      (asset) => asset.mediaType === "image" && !asset.altText.startsWith("[Plantilla:"),
    );
    for (const [index, slide] of template.slides.entries()) {
      const title = String(data[slide.titleField] ?? "").trim();
      const body = slide.bodyField ? String(data[slide.bodyField] ?? "").trim() : "";
      const photo = photos.length ? photos[index % photos.length] : undefined;
      let imageLayer = "";
      if (photo?.url) {
        const allowedBases = [process.env.MEDIA_PUBLIC_BASE_URL, process.env.PUBLIC_BASE_URL]
          .filter(Boolean)
          .map((value) => String(value).replace(/\/$/, ""));
        const allowed = allowedBases.some((base) => photo.url.startsWith(`${base}/`));
        if (!allowed)
          throw new Error(
            "La foto debe estar cargada en el almacenamiento público de Afterstage para usarla en una plantilla",
          );
        const response = await fetch(photo.url, { signal: AbortSignal.timeout(5000), redirect: "error" });
        const contentType = response.headers.get("content-type") ?? "";
        const declaredLength = Number(response.headers.get("content-length") ?? 0);
        if (
          !response.ok ||
          !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(contentType.split(";")[0]!.toLowerCase())
        )
          throw new Error("No se pudo leer la foto adjunta para generar la plantilla");
        if (declaredLength > 8 * 1024 * 1024)
          throw new Error("La foto supera el límite de 8 MiB para generar la plantilla");
        const bytes = await readBounded(response, 8 * 1024 * 1024);
        const isPhotoStory = template.outputType === "story" && template.visualStyle.layout === "photo-overlay";
        const storyPhotoBox = { width: template.canvas.width - 120, height: 1050, top: 220 };
        const normalized = isPhotoStory
          ? await sharp(bytes)
              .rotate()
              .resize(storyPhotoBox.width, storyPhotoBox.height, { fit: "inside" })
              .jpeg()
              .toBuffer({ resolveWithObject: true })
          : {
              data: await sharp(bytes)
                .rotate()
                .resize(template.canvas.width, template.canvas.height, {
                  fit: "cover",
                  position: sharp.strategy.attention,
                })
                .jpeg()
                .toBuffer(),
              info: { width: template.canvas.width, height: template.canvas.height },
            };
        const overlayColor = template.visualStyle.palette.overlay;
        if (isPhotoStory) {
          const left = Math.round((template.canvas.width - normalized.info.width) / 2);
          const top = storyPhotoBox.top + Math.round((storyPhotoBox.height - normalized.info.height) / 2);
          imageLayer = `<image href="data:image/jpeg;base64,${normalized.data.toString("base64")}" x="${left}" y="${top}" width="${normalized.info.width}" height="${normalized.info.height}"/>`;
        } else {
          const overlay =
            template.visualStyle.layout === "photo-overlay"
              ? `<defs><linearGradient id="story-shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${overlayColor}" stop-opacity="0.08"/><stop offset="42%" stop-color="${overlayColor}" stop-opacity="0.08"/><stop offset="100%" stop-color="${overlayColor}" stop-opacity="0.82"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#story-shade)"/>`
              : `<rect width="100%" height="100%" fill="${overlayColor}" opacity="0.56"/>`;
          imageLayer = `<image href="data:image/jpeg;base64,${normalized.data.toString("base64")}" x="0" y="0" width="${template.canvas.width}" height="${template.canvas.height}" preserveAspectRatio="xMidYMid slice"/>${overlay}`;
        }
      }
      const { width, height } = template.canvas;
      const titleFont = title.length > 52 ? 62 : title.length > 30 ? 76 : 94;
      const photoOverlay =
        template.outputType === "story" && template.visualStyle.layout === "photo-overlay" && Boolean(imageLayer);
      const textLeft = 80;
      const primaryTextColor = imageLayer ? "#ffffff" : template.visualStyle.palette.foreground;
      const secondaryTextColor = primaryTextColor;
      let storyCopy = "";
      if (photoOverlay) {
        const titleTop = 1320;
        const titleLayout = await fitTextToBox(title || item.title, width - 160, 150, 60, 27);
        const bodyTop = titleTop + titleLayout.lines.length * titleLayout.lineHeight + 18;
        let bodyLayout: FittedTextLayout = { lines: [], widths: [], fontSize: 24, lineHeight: 38, maxLines: 0 };
        if (body) bodyLayout = await fitTextToBox(body, width - 160, 110, 24, 18);
        const source = String(data.source ?? "").trim();
        if (!source) throw new Error("Completá la fuente para que aparezca en la historia");
        const sourceTop = bodyTop + bodyLayout.lines.length * bodyLayout.lineHeight + 20;
        const credit = String(photo?.credit || item.photographer || "").trim();
        const safeBottom = Math.round(height * 0.93);
        const sourceAvailable = Math.min(110, safeBottom - sourceTop - (credit ? 60 : 0));
        if (sourceAvailable < 42)
          throw new Error("El titular y el contexto no dejan espacio seguro para mostrar la fuente");
        const sourceLayout = await fitTextToBox(`FUENTE · ${source}`, width - 160, sourceAvailable, 23, 18);
        const creditTop = sourceTop + sourceLayout.lines.length * sourceLayout.lineHeight + 14;
        let creditLayout: FittedTextLayout | undefined;
        if (credit) {
          const creditAvailable = safeBottom - creditTop;
          if (creditAvailable < 38) throw new Error("El titular, contexto y fuente no dejan espacio para el crédito");
          creditLayout = await fitTextToBox(`FOTO · ${credit}`, width - 160, creditAvailable, 21, 18);
        }
        const copyBottom = creditLayout
          ? creditTop + creditLayout.lines.length * creditLayout.lineHeight
          : sourceTop + sourceLayout.lines.length * sourceLayout.lineHeight;
        if (copyBottom > height * 0.9)
          throw new Error("El texto de la historia supera el área segura; acortá el titular, contexto o fuente");
        storyCopy = `${svgTextLines(titleLayout.lines, textLeft, titleTop, titleLayout.fontSize, titleLayout.lineHeight, primaryTextColor, 900)}${svgTextLines(bodyLayout.lines, textLeft, bodyTop, bodyLayout.fontSize, bodyLayout.lineHeight, secondaryTextColor, 500)}${svgTextLines(sourceLayout.lines, textLeft, sourceTop, sourceLayout.fontSize, sourceLayout.lineHeight, primaryTextColor, 600)}${creditLayout ? svgTextLines(creditLayout.lines, textLeft, creditTop, creditLayout.fontSize, creditLayout.lineHeight, primaryTextColor, 600) : ""}`;
      } else {
        const titleTop = 390;
        const bodyTop = Math.round(height * 0.72);
        const titleLayout = await fitTextToBox(title || item.title, width - 160, bodyTop - titleTop - 40, titleFont);
        storyCopy = `${svgTextLines(titleLayout.lines, textLeft, titleTop, titleLayout.fontSize, titleLayout.lineHeight, primaryTextColor, 900)}${svgText(body, textLeft, bodyTop, 36, 48, secondaryTextColor, 500, 46, 4)}`;
      }
      const storyBrand = photoOverlay
        ? `<text x="${textLeft}" y="112" font-family="Arial,sans-serif" font-size="28" font-weight="900" letter-spacing="3" fill="${primaryTextColor}">${xml(template.visualStyle.coverEyebrow)}</text><path d="M${textLeft} 146h96" stroke="${template.visualStyle.palette.accent}" stroke-width="6" stroke-linecap="round"/>`
        : "";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${slide.background}"/>${imageLayer}${photoOverlay ? "" : `<rect x="54" y="54" width="${width - 108}" height="${height - 108}" fill="none" stroke="${slide.accent}" stroke-width="8"/><path d="M80 170h150" stroke="${slide.accent}" stroke-width="18"/>`}${storyBrand}<text x="${textLeft}" y="${photoOverlay ? 200 : 240}" font-family="Arial,sans-serif" font-size="${photoOverlay ? 26 : 32}" font-weight="700" letter-spacing="5" fill="${primaryTextColor}">${xml(slide.eyebrow || "AFTERSTAGE")}</text>${storyCopy}${photoOverlay ? "" : `<text x="${textLeft}" y="${height - 92}" font-family="Arial,sans-serif" font-size="28" font-weight="700" letter-spacing="3" fill="${primaryTextColor}">AFTERSTAGE  ·  ${String(index + 1).padStart(2, "0")}/${String(template.slides.length).padStart(2, "0")}</text>`}</svg>`;
      const buffer = await sharp(Buffer.from(svg)).png().toBuffer();
      assets.push({ buffer, altText: `${item.title} — diapositiva ${index + 1}`, credit: item.photographer || "" });
    }
    return assets;
  }
  async renderEditorialPressPoster(
    headline: string,
    context: string,
    photo: EditorialPressImage,
  ): Promise<RenderedTemplateAsset[]> {
    const width = 1080;
    const height = 1350;
    const headerHeight = 320;
    const fitted = await sharp(photo.buffer)
      .rotate()
      .resize(width, height - headerHeight - 12, { fit: "inside" })
      .jpeg({ quality: 94, chromaSubsampling: "4:4:4" })
      .toBuffer({ resolveWithObject: true });
    const left = Math.round((width - fitted.info.width) / 2);
    const top = headerHeight + Math.round((height - headerHeight - fitted.info.height) / 2);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#f2efe8"/><text x="72" y="112" font-family="Arial,sans-serif" font-size="66" font-weight="900" letter-spacing="-2" fill="#17171b">AFTER</text><text x="72" y="192" font-family="Arial,sans-serif" font-size="66" font-weight="900" letter-spacing="-2" fill="#17171b">STAGE</text><text x="283" y="192" font-family="Arial,sans-serif" font-size="76" font-weight="900" fill="#7b35ff">.</text><text x="530" y="78" font-family="Arial,sans-serif" font-size="22" font-weight="700" letter-spacing="4" fill="#7b35ff">AGENDA MUSICAL</text>${svgText(headline, 530, 130, 36, 42, "#17171b", 800, 24, 3)}${svgText(context, 530, 264, 22, 29, "#49464d", 500, 40, 2)}<path d="M72 302h936" stroke="#7b35ff" stroke-width="7"/></svg>`;
    const buffer = await sharp(Buffer.from(svg))
      .composite([{ input: fitted.data, left, top }])
      .jpeg({ quality: 94, chromaSubsampling: "4:4:4" })
      .toBuffer();
    return [
      {
        buffer,
        altText: photo.altText,
        credit: photo.credit,
        photoRights: photo.photoRights,
      },
    ];
  }
}
