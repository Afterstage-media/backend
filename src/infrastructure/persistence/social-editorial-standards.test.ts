import assert from "node:assert/strict";
import test from "node:test";
import { MemorySocialTemplateStore } from "./social-templates.js";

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
