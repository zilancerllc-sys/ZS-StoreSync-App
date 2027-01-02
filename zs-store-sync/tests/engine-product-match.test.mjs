// S1 + M2: which product / variant on this store a source one belongs to.
import test from "node:test";
import assert from "node:assert/strict";
import { product, variant, sourceStore, targetStore, runEngine } from "./helpers/engine-harness.mjs";

const one = (id, handle, title, sku, price) => product({ id, handle, title, variants: [variant({ sku, price })] });
const has = (id, handle, title, sku, price, more = {}) => ({
  id, handle, title, status: "ACTIVE", vs: [{ id: `v-${id}`, sku, price, title: "Default Title", selectedOptions: [] }], ...more,
});
const red = one("S1", "red-mug", "Red Mug", "MUG", "10.00");
const blue = one("S2", "blue-mug", "Blue Mug", "MUG", "25.00");

test("migrate: two products that share a SKU are both copied", async () => {
  const t = targetStore([]);
  const r = await runEngine({ source: sourceStore([red, blue]), target: t, mode: "migrate" });
  assert.deepEqual(t.show(), ["red-mug|Red Mug|MUG=10.00", "blue-mug|Blue Mug|MUG=25.00"]);
  assert.equal(r.created, 2);
  assert.equal(r.failed, 0);
});

test("sync: products that share a SKU each update their own copy, by handle", async () => {
  const t = targetStore([has("T1", "red-mug", "Red Mug", "MUG", "1.00"), has("T2", "blue-mug", "Blue Mug", "MUG", "2.00")]);
  const r = await runEngine({ source: sourceStore([red, blue]), target: t });
  assert.deepEqual(t.show(), ["red-mug|Red Mug|MUG=10.00", "blue-mug|Blue Mug|MUG=25.00"]);
  assert.equal(r.failed, 0);
});

test("sync: this store's own product with the same SKU is never overwritten", async () => {
  const t = targetStore([has("T7", "gift-box", "Own Gift Box", "MUG", "99.00")]);
  const r = await runEngine({ source: sourceStore([red]), target: t });
  assert.deepEqual(t.show(), ["gift-box|Own Gift Box|MUG=99.00"]);
  assert.equal(r.failed, 1);
  assert.ok(r.logs.some((l) => /Red Mug/.test(l) && /Own Gift Box/.test(l) && /nothing was changed/i.test(l)), r.logs.join("\n"));
});

test("sync: the handle wins over another product's SKU", async () => {
  const t = targetStore([has("T7", "gift-box", "Own Gift Box", "MUG", "99.00"), has("T1", "red-mug", "Red Mug", "OLD", "9.00")]);
  await runEngine({ source: sourceStore([red]), target: t });
  assert.deepEqual(t.show(), ["gift-box|Own Gift Box|MUG=99.00", "red-mug|Red Mug|MUG=10.00"]);
});

test("sync: a product whose handle changed is still found by SKU (same title, or copied by this pairing)", async () => {
  let t = targetStore([has("T1", "old-mug", "red mug ", "MUG", "1.00")]);
  let r = await runEngine({ source: sourceStore([red]), target: t });
  assert.deepEqual(t.show(), ["red-mug|Red Mug|MUG=10.00"]);
  assert.equal(r.updated, 1);
  t = targetStore([has("T1", "old-mug", "Crimson Cup", "MUG", "1.00")]);
  r = await runEngine({ source: sourceStore([red]), target: t, isCreatedItem: async (gid) => gid === "T1" });
  assert.deepEqual(t.show(), ["red-mug|Red Mug|MUG=10.00"]);
});

test("sync: two candidates on this store with the SKU: skipped and counted as failed", async () => {
  const t = targetStore([has("T1", "a", "Red Mug", "MUG", "1.00"), has("T2", "b", "Red Mug", "MUG", "2.00")]);
  const r = await runEngine({ source: sourceStore([red]), target: t });
  assert.deepEqual(t.show(), ["a|Red Mug|MUG=1.00", "b|Red Mug|MUG=2.00"]);
  assert.equal(r.failed, 1);
});

test("sync: a SKU on two source products that both lack a copy by handle: skipped, not guessed", async () => {
  const t = targetStore([has("T1", "mug", "Red Mug", "MUG", "1.00")]);
  const r = await runEngine({ source: sourceStore([red, blue]), target: t });
  assert.deepEqual(t.show(), ["mug|Red Mug|MUG=1.00"]);
  assert.equal(r.failed, 2);
});

// ── variants ────────────────────────────────────────────────────────────────
const size = (s, price, sku) => variant({ sku, title: s, price, selectedOptions: [{ name: "Size", value: s }] });
const tv = (id, s, price, sku) => ({ id, sku, price, title: s, selectedOptions: [{ name: "Size", value: s }] });
const tee = (...vs) => product({ id: "S3", handle: "tee", title: "Tee", options: [{ name: "Size", values: ["S", "M", "L"] }], variants: vs });
const teeHere = (...vs) => targetStore([{ id: "T3", handle: "tee", title: "Tee", status: "ACTIVE", options: [{ name: "Size", values: ["S", "M"] }], vs }]);

test("variants that share a SKU are matched by their options", async () => {
  const t = teeHere(tv("VS", "S", "8.00", "TEE"), tv("VM", "M", "18.00", "TEE"));
  const r = await runEngine({ source: sourceStore([tee(size("S", "10.00", "TEE"), size("M", "20.00", "TEE"))]), target: t });
  assert.deepEqual(t.show(), ["tee|Tee|TEE=10.00,TEE=20.00"]);
  assert.deepEqual(t.sent("VariantsBulkUpdate")[0].variants.map((v) => v.id), ["VS", "VM"]);
  assert.equal(r.failed, 0);
});

test("a renamed option value is still found by its own SKU", async () => {
  const t = teeHere(tv("VS", "Small", "8.00", "T-S"), tv("VM", "M", "18.00", "T-M"));
  await runEngine({ source: sourceStore([tee(size("S", "10.00", "T-S"), size("M", "20.00", "T-M"))]), target: t });
  assert.deepEqual(t.show(), ["tee|Tee|T-S=10.00,T-M=20.00"]);
});

test("a shared SKU that could be two variants: left alone, product counted as failed", async () => {
  const t = teeHere(tv("V1", "Small", "8.00", "TEE"), tv("V2", "Medium", "18.00", "TEE"));
  const r = await runEngine({ source: sourceStore([tee(size("S", "10.00", "TEE"), size("M", "20.00", "TEE"))]), target: t });
  assert.deepEqual(t.show(), ["tee|Tee|TEE=8.00,TEE=18.00"]);
  assert.equal(r.failed, 1);
  assert.equal(r.updated, 0);
});

test("a new size that shares the SKU is created", async () => {
  const t = teeHere(tv("VS", "S", "8.00", "TEE"), tv("VM", "M", "18.00", "TEE"));
  await runEngine({ source: sourceStore([tee(size("S", "10.00", "TEE"), size("M", "20.00", "TEE"), size("L", "30.00", "TEE"))]), target: t });
  assert.deepEqual(t.show(), ["tee|Tee|TEE=10.00,TEE=20.00,TEE=30.00"]);
});

// ── M3: a variant that didn't land is a failure ─────────────────────────────
for (const [name, over] of [
  ["refused", { VariantsBulkUpdate: { productVariantsBulkUpdate: { userErrors: [{ field: ["variants"], message: "Price is invalid" }] } } }],
  ["not answered", { VariantsBulkUpdate: () => { throw new Error("fetch failed"); } }],
]) {
  test(`a variant update that is ${name} counts the product as failed, once`, async () => {
    const t = targetStore([has("T1", "red-mug", "Red Mug", "MUG", "5.00")], over);
    const r = await runEngine({ source: sourceStore([red]), target: t });
    assert.deepEqual([r.updated, r.failed, r.total], [0, 1, 1]);
    assert.ok(r.logs.some((l) => /^✕ Not fully synced: Red Mug/.test(l)));
  });
}
