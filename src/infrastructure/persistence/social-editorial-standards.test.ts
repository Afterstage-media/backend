import assert from "node:assert/strict";
import test from "node:test";
import { MemorySocialTemplateStore } from "./social-templates.js";
import {
  defaultSocialEditorialStandards,
  formatSocialEditorialStandards,
  socialEditorialStandardsSchema,
} from "../../domain/content/social-editorial-standards.js";

test("mantiene compatible el estándar legado y agrega criterios visuales separados al prompt", () => {
  const legacy = defaultSocialEditorialStandards().standards;
  assert.equal(legacy.visualPolicy, undefined);
  assert.equal(socialEditorialStandardsSchema.parse(legacy).images.length, legacy.images.length);

  const standards = socialEditorialStandardsSchema.parse({
    ...legacy,
    visualPolicy: {
      relevance: "Coincidir con artista y tema de esta pieza.",
      quality: "Debe leerse bien en pantalla móvil.",
      truth: "No afirmar fecha ni lugar sin evidencia.",
      provenance: "Anotar medio o archivo de procedencia; no inventar permiso ni crédito.",
    },
  });
  const prompt = formatSocialEditorialStandards(standards);

  assert.match(prompt, /Relevancia: Coincidir con artista y tema de esta pieza/);
  assert.match(prompt, /Calidad y legibilidad: Debe leerse bien en pantalla móvil/);
  assert.match(prompt, /Contexto y veracidad: No afirmar fecha ni lugar sin evidencia/);
  assert.match(prompt, /Procedencia y atribución: Anotar medio o archivo de procedencia/);
  assert.match(prompt, /Una fuente no oficial no descalifica por sí sola/);
  assert.match(prompt, /no se requiere una aprobación humana individual/);
  assert.match(prompt, /no inventes autoría ni derechos/);
});

test("los estándares comienzan en defaults y rechazan una revisión optimista obsoleta", async () => {
  const store = new MemorySocialTemplateStore();
  const initial = await store.getEditorialStandards();
  assert.equal(initial.revision, 0);
  assert.equal(initial.updatedAt, null);

  const changed = { ...initial.standards, purpose: "Propósito sintético de prueba" };
  const saved = await store.updateEditorialStandards(changed, "synthetic-test", initial.revision);
  assert.equal(saved.revision, 1);
  assert.equal(saved.updatedBy, "synthetic-test");
  assert.equal(saved.standards.purpose, changed.purpose);

  await assert.rejects(
    store.updateEditorialStandards(initial.standards, "stale-editor", initial.revision),
    /EDITORIAL_STANDARDS_CONFLICT:1/,
  );
  assert.equal((await store.getEditorialStandards()).standards.purpose, changed.purpose);
});
