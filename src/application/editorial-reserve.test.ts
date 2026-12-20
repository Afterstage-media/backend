import test from "node:test";
import assert from "node:assert/strict";
import {
  chooseEditorialReserve,
  editorialReserve,
  isPreparationOnlyStory,
  reserveCaption,
  validEditorialReserve,
} from "./editorial-reserve.js";

test("la reserva respeta vigencia y no repite piezas usadas", () => {
  assert.equal(validEditorialReserve("2026-12-19").length, 0);
  assert.equal(validEditorialReserve("2027-04-01").length, 0);
  const used = new Set([editorialReserve[0].id]);
  const selected = chooseEditorialReserve("2026-12-20", used);
  assert.ok(selected);
  assert.notEqual(selected.id, editorialReserve[0].id);
  assert.ok(selected.slides.every((slide) => slide.body.length >= 20));
  assert.ok(reserveCaption(selected).includes(selected.slides[0].title));
  assert.equal(chooseEditorialReserve("2026-12-20", new Set(editorialReserve.map((entry) => entry.id))), undefined);
});

test("BOM queda reservado para preparación", () => {
  assert.equal(isPreparationOnlyStory("BOM suma dos nuevas fechas en Buenos Aires"), true);
  assert.equal(isPreparationOnlyStory("Festival anuncia nueva grilla"), false);
});
