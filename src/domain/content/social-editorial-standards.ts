import { z } from "zod";

export const socialEditorialStandards = {
  purpose:
    "Producir periodismo musical útil, atractivo y verificable; el gancho sirve a la información y no la reemplaza.",
  accuracy: [
    "No inventes ni completes por inferencia fechas, horarios, precios, venues, integrantes, canciones, citas, cifras o reacciones.",
    "Diferenciá hechos comprobados, declaraciones atribuidas y observación propia. Conservá la atribución y el sentido de toda cita.",
    "Si falta un dato esencial o las fuentes discrepan, pedí la fuente o dejá el dato fuera; nunca publiques marcadores internos como [VERIFICAR].",
    "Para noticias sensibles o de última hora, usá confirmación primaria; no presentes rumores como hechos.",
  ],
  writing: [
    "Escribí en español rioplatense claro, con nombres y acentos correctos; una idea por lámina y progresión narrativa.",
    "Usá titulares específicos y proporcionales a la evidencia; evitá clickbait, grandilocuencia y clichés.",
    "El caption debe sumar contexto, atribución, créditos y enlace/fuente; no repetir literalmente las láminas.",
    "Respetá el límite técnico de 180 caracteres por lámina y preferí frases breves que se lean sobre una foto.",
  ],
  images: [
    "Usá fotos vinculadas a la escena que describen; no atribuyas identidad, lugar, fecha o acción que no esté confirmada.",
    "Incluí texto alternativo descriptivo y crédito fotográfico cuando corresponda; no inventes autoría ni derechos.",
    "Elegí entre 5 y 9 láminas si el material sostiene una secuencia; usá menos cuando la historia sea breve y no agregues relleno.",
  ],
  finalCheck: [
    "¿Cada afirmación concreta está en el material o atribuida a una fuente identificable?",
    "¿La portada informa el enfoque real y las láminas desarrollan la historia sin repetirse?",
    "¿Se verificaron nombres, fechas, lugares, citas, enlaces, créditos y texto alternativo?",
    "¿Hay datos pendientes o contradicciones que deban consultarse antes de guardar el borrador?",
  ],
};

const ruleList = z.array(z.string().trim().min(1).max(500)).min(1).max(30);
export const socialEditorialStandardsSchema = z.object({
  purpose: z.string().trim().min(1).max(1000),
  accuracy: ruleList,
  writing: ruleList,
  images: ruleList,
  finalCheck: ruleList,
});
export type SocialEditorialStandards = z.infer<typeof socialEditorialStandardsSchema>;
export type SocialEditorialStandardsRecord = {
  standards: SocialEditorialStandards;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
};
export const defaultSocialEditorialStandards = (): SocialEditorialStandardsRecord => ({
  standards: structuredClone(socialEditorialStandards),
  revision: 0,
  updatedAt: null,
  updatedBy: null,
});

export const formatSocialEditorialStandards = (standards: SocialEditorialStandards) =>
  [
    "ESTÁNDAR EDITORIAL GLOBAL DE PUBLICACIÓN (no reemplaza la guía del tipo de pieza, el estilo visual ni la voz del notero):",
    `Propósito: ${standards.purpose}`,
    "Precisión:",
    ...standards.accuracy.map((rule) => `- ${rule}`),
    "Redacción:",
    ...standards.writing.map((rule) => `- ${rule}`),
    "Imágenes:",
    ...standards.images.map((rule) => `- ${rule}`),
    "Control final:",
    ...standards.finalCheck.map((rule) => `- ${rule}`),
  ].join("\n");
