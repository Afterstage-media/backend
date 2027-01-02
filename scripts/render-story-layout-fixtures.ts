import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { SocialTemplateRenderer } from "../src/infrastructure/integrations/social-template-renderer.js";

const outputDirectory = process.argv[2] || "/tmp/afterstage-story-layout-fixtures";
const sizes = {
  portrait: { width: 720, height: 1280, people: 1 },
  group: { width: 1400, height: 1000, people: 3 },
  horizontal: { width: 1600, height: 900, people: 2 },
} as const;
const media = new Map<string, Buffer>();
const colors = ["#e84965", "#3f93bd", "#eda644"];

for (const [name, size] of Object.entries(sizes)) {
  const people = Array.from({ length: size.people }, (_, index) => {
    const center = ((index + 1) * size.width) / (size.people + 1);
    const headY = Math.round(size.height * 0.34);
    const radius = Math.round(Math.min(size.width / size.people, size.height) * 0.095);
    const bodyY = headY + radius;
    const bodyWidth = radius * 2.5;
    const bodyHeight = Math.round(radius * 3.1);
    return `<circle cx="${center}" cy="${headY}" r="${radius}" fill="${colors[index % colors.length]}"/><path d="M${center - bodyWidth / 2} ${bodyY} Q${center} ${bodyY - radius / 2} ${center + bodyWidth / 2} ${bodyY} L${center + bodyWidth / 2} ${bodyY + bodyHeight} L${center - bodyWidth / 2} ${bodyY + bodyHeight} Z" fill="${colors[index % colors.length]}"/>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#263243"/><stop offset="1" stop-color="#090b10"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#bg)"/>${people}<path d="M0 ${Math.round(size.height * 0.82)}H${size.width}" stroke="#7b35ff" stroke-width="12"/><text x="32" y="${size.height - 36}" font-family="Arial" font-size="28" fill="#f4f0e8">SYNTHETIC ${name.toUpperCase()} PHOTO</text></svg>`;
  media.set(`https://afterstage.test/media/${name}.png`, await sharp(Buffer.from(svg)).png().toBuffer());
}

const previousFetch = globalThis.fetch;
const previousBase = process.env.MEDIA_PUBLIC_BASE_URL;
process.env.MEDIA_PUBLIC_BASE_URL = "https://afterstage.test/media";
globalThis.fetch = (async (input) => {
  const bytes = media.get(String(input));
  return bytes
    ? new Response(bytes, { headers: { "content-type": "image/png", "content-length": String(bytes.length) } })
    : new Response(null, { status: 404 });
}) as typeof fetch;

try {
  await mkdir(outputDirectory, { recursive: true });
  const template = {
    slug: "noticia-musical-historia",
    outputType: "story",
    canvas: { width: 1080, height: 1920 },
    visualStyle: {
      layout: "photo-overlay",
      coverEyebrow: "AFTERSTAGE · HISTORIA",
      palette: { background: "#111114", foreground: "#f4f0e8", accent: "#7b35ff", overlay: "#080808" },
    },
    slides: [
      {
        eyebrow: "DATO CLAVE · MÚSICA",
        titleField: "headline",
        bodyField: "body",
        background: "#111114",
        accent: "#7b35ff",
      },
    ],
  } as any;
  for (const name of Object.keys(sizes)) {
    const photoUrl = `https://afterstage.test/media/${name}.png`;
    const [rendered] = await new SocialTemplateRenderer().render(
      template,
      {
        title: "Banda Prisma confirma una fecha especial en Córdoba",
        photographer: `Crédito sintético · ${name}`,
        assets: [{ url: photoUrl, mediaType: "image", altText: `Retrato sintético ${name}` }],
      } as any,
      {
        headline: "Banda Prisma confirma una fecha especial en Córdoba",
        body: "El show será el 14 de marzo. La preventa comienza el lunes a las 10, según la productora.",
        source: "Productora · anuncio publicado el 2 de enero",
      },
    );
    await writeFile(path.join(outputDirectory, `${name}.png`), rendered!.buffer);
  }
  process.stdout.write(`${outputDirectory}\n`);
} finally {
  globalThis.fetch = previousFetch;
  if (previousBase === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
  else process.env.MEDIA_PUBLIC_BASE_URL = previousBase;
}
