// Which product is whose copy when handles, titles and SKUs change hands, and
// copies an earlier run didn't finish.
import test from "node:test";
import assert from "node:assert/strict";
import { conn, product, productLinks, variant, sourceStore, targetStore, runEngine } from "./helpers/engine-harness.mjs";

const one = (id, handle, title, sku, price, o = {}) => product({ id, handle, title, variants: [variant({ sku, price, barcode: o.barcode ?? null })], ...o });
const has = (id, handle, title, sku, price, o = {}) => ({
  id, handle, title, status: "ACTIVE", vs: [{ id: `v-${id}`, sku, price, barcode: o.barcode ?? null, title: "Default Title", selectedOptions: [] }], ...o,
});
const size = (s, sku, o = {}) => variant({ sku, price: "10.00", title: s, selectedOptions: [{ name: "Size", value: s }], ...o });
const tee = (o = {}) => product({
  id: "S1", handle: "tee", title: "Tee", options: [{ name: "Size", values: ["S", "M"] }], ...o,
  variants: ["S", "M"].map((s) => size(s, `T-${s}`, { media: conn([{ id: "M1", image: { url: "https://x/a.jpg" } }]) })),
});
const show = (t) => t.products.map((p) => `${p.id} ${p.handle}|${p.title}|${p.status}|${p.vs.map((v) => `${v.sku || "-"}=${v.price}`).join(",")}`);
const ticks = async (n = 600) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const keep = { enabled: true, adjust: "percent", amount: 20, direction: "up", rounding: "none", compareAt: "same", keepTargetPrices: true };

// ── S1: never on sale at 0.00 ───────────────────────────────────────────────
const mug = (o) => one("S2", "mug", "Mug", "MUG", "10.00", o);
const draft = (o = {}) => has("T1", "mug", "Mug", "", "0.00", { status: "DRAFT", ...o });
const begun = () => productLinks([{ sourceGid: "S2", targetGid: "T1", unfinished: true }]);

for (const mode of ["migrate", "sync"]) {
  test(`${mode}: the $0.00 placeholder is priced as a new variant, also when this store's prices are kept`, async () => {
    const t = targetStore([draft()]);
    const links = begun();
    await runEngine({ source: sourceStore([mug()]), target: t, mode, productLinks: links, isCreatedItem: async () => true, priceRule: keep });
    assert.deepEqual(show(t), ["T1 mug|Mug|ACTIVE|MUG=12.00"]);
    assert.equal(links.rows[0].unfinished, false);
  });
}
test("sync: the same for an unfinished copy from before they were noted", async () => {
  const t = targetStore([draft()]);
  await runEngine({ source: sourceStore([mug()]), target: t, isCreatedItem: async () => true, priceRule: keep });
  assert.deepEqual(show(t), ["T1 mug|Mug|ACTIVE|MUG=12.00"]);
});
test("sync: a draft doesn't go live while a variant is 0.00 here and not on the source", async () => {
  const t = targetStore([draft()]);
  const r = await runEngine({ source: sourceStore([mug()]), target: t, isCreatedItem: async () => false, priceRule: keep });
  assert.equal(t.products[0].status, "DRAFT");
  assert.equal(t.products[0].vs[0].price, "0.00");
  assert.equal(r.failed, 1);
  assert.ok(r.logs.some((l) => /cost 0\.00 here but not on the source/.test(l)), r.logs.join("\n"));
});
test("sync: a product that is free on the source too does go live", async () => {
  const t = targetStore([draft()]);
  await runEngine({ source: sourceStore([one("S2", "mug", "Mug", "MUG", "0.00")]), target: t });
  assert.equal(t.products[0].status, "ACTIVE");
});

// ── S2: what was begun gets finished, and nothing else is touched ───────────
for (const status of ["ACTIVE", "DRAFT", "ARCHIVED"]) {
  for (const [when, stopped] of [
    ["before its variants", (t) => t.products.length === 1],
    ["after its variants, before its status", (t) => t.products[0]?.vs.length === 2],
  ]) {
    test(`migrate, source ${status}: stopped ${when}, the next Migrate finishes it once`, async () => {
      const t = targetStore([]);
      const links = productLinks();
      const real = t.graphql.bind(t);
      let dead = false;
      t.graphql = async (q, o) => {
        dead ||= stopped(t);
        return dead ? new Promise(() => {}) : real(q, o);
      };
      const source = () => sourceStore([tee({ status })]);
      void runEngine({ source: source(), target: t, mode: "migrate", productLinks: links });
      await ticks();
      assert.equal(links.rows[0].unfinished, true);
      const again = targetStore(t.products);
      await runEngine({ source: source(), target: again, mode: "migrate", productLinks: links });
      assert.deepEqual(show(again).map((s) => s.replace(/^\S+ /, "")), [`tee|Tee|${status}|T-S=10.00,T-M=10.00`]);
      const third = targetStore(t.products);
      const r = await runEngine({ source: source(), target: third, mode: "migrate", productLinks: links });
      assert.equal(r.skipped, 1);
      assert.ok(!third.log.some(([op]) => /Update|Create|Publish/.test(op)));
    });
  }
}
test("migrate: a finished free product the merchant renamed and made a draft is left alone", async () => {
  for (const links of [productLinks(), productLinks([{ sourceGid: "S2", targetGid: "T1", unfinished: false }])]) {
    const t = targetStore([draft({ title: "My own text" })]);
    const r = await runEngine({ source: sourceStore([one("S2", "mug", "Free gift", "", "0.00")]), target: t, mode: "migrate", productLinks: links, isCreatedItem: async () => true });
    assert.deepEqual(show(t), ["T1 mug|My own text|DRAFT|-=0.00"]);
    assert.equal(r.skipped, 1);
  }
});
test("migrate: finishing keeps the text and prices the merchant gave the draft meanwhile, and leaves it a draft; once live it isn't touched", async () => {
  const mine = () => draft({ title: "My mug", vs: [{ id: "V1", sku: "OWN", price: "7.00", title: "Default Title", selectedOptions: [] }] });
  let t = targetStore([mine()]);
  const links = begun();
  const r = await runEngine({ source: sourceStore([mug()]), target: t, mode: "migrate", productLinks: links });
  assert.deepEqual(show(t), ["T1 mug|My mug|DRAFT|OWN=7.00"]);
  assert.equal(links.rows[0].unfinished, false);
  assert.match(r.logs.join("\n"), /Finished: Mug.*stays a draft/);
  for (const status of ["ACTIVE", "ARCHIVED"]) {
    t = targetStore([{ ...draft(), status }]);
    await runEngine({ source: sourceStore([mug()]), target: t, mode: "migrate", productLinks: begun() });
    assert.deepEqual(show(t), [`T1 mug|Mug|${status}|-=0.00`]);
  }
});

// ── S3: handles that change hands ───────────────────────────────────────────
const oldTee = one("P1", "summer-tee-2025", "Summer Tee 2025", "OLD1", "10.00");
const newTee = one("P2", "summer-tee", "Summer Tee 2026", "NEW1", "30.00");
const here = () => targetStore([has("T1", "summer-tee", "Summer Tee 2025", "OLD1", "9.00")]);
for (const [name, links] of [["noted", () => productLinks([{ sourceGid: "P1", targetGid: "T1", unfinished: false }])], ["not noted", () => productLinks()]]) {
  for (const list of [[oldTee, newTee], [newTee, oldTee]]) {
    test(`sync: a reused handle, pair ${name}, ${list[0].id} first: each product gets its own copy`, async () => {
      const t = here();
      const r = await runEngine({ source: sourceStore(list), target: t, productLinks: links(), isCreatedItem: async (g) => g === "T1" });
      assert.deepEqual(show(t).map((s) => s.replace(/^gid\S+/, "new")), ["T1 summer-tee-2025|Summer Tee 2025|ACTIVE|OLD1=10.00", "new summer-tee|Summer Tee 2026|ACTIVE|NEW1=30.00"]);
      assert.equal(r.failed, 0);
    });
  }
}
test("sync: only the new product with the reused handle is synced: nothing is overwritten, it is counted as failed", async () => {
  const t = here();
  const source = sourceStore([oldTee, newTee], { Products: () => ({ products: conn([newTee]) }) });
  const r = await runEngine({ source, target: t, productLinks: productLinks() });
  assert.deepEqual(show(t), ["T1 summer-tee|Summer Tee 2025|ACTIVE|OLD1=9.00"]);
  assert.equal(r.failed, 1);
});
test("sync: a product made again on the source under the same handle still updates its copy", async () => {
  const t = here();
  const links = productLinks([{ sourceGid: "P0", targetGid: "T1", unfinished: false }]);
  await runEngine({ source: sourceStore([newTee]), target: t, productLinks: links });
  assert.deepEqual(show(t), ["T1 summer-tee|Summer Tee 2026|ACTIVE|NEW1=30.00"]);
  assert.equal((await links.get("P2")).targetGid, "T1");
});
test("sync: a SKU that moved to another source product doesn't take the copy along", async () => {
  const a = one("P1", "a", "Alpha", "NEW", "10.00");
  const b = one("P2", "b", "Beta", "OLD", "20.00");
  const t = targetStore([has("T1", "a", "Alpha", "OLD", "1.00")]);
  const r = await runEngine({ source: sourceStore([b, a]), target: t, productLinks: productLinks(), isCreatedItem: async () => true });
  assert.ok(show(t).includes("T1 a|Alpha|ACTIVE|NEW=10.00"), show(t).join("\n"));
  assert.ok(r.failed <= 1);
});

// ── M1: renamed or translated copies ────────────────────────────────────────
const translated = (o = {}) => ({
  id: "T1", handle: "t-shirt-de", title: "T-Hemd", status: "ACTIVE", options: [{ name: "Size", values: ["S", "M"] }],
  vs: ["S", "M"].map((s) => ({ id: `V${s}`, sku: `T-${s}`, price: "9.00", title: s, selectedOptions: [{ name: "Size", value: s }] })), ...o,
});
test("sync: a translated copy with the same SKUs, one to one, is still synced", async () => {
  const t = targetStore([translated()]);
  const r = await runEngine({ source: sourceStore([tee()]), target: t });
  assert.deepEqual([r.updated, r.failed], [1, 0]);
  assert.equal(t.products[0].vs[0].price, "10.00");
});
test("sync: one SKU more or less on either side: not the same product", async () => {
  const t = targetStore([translated({ vs: translated().vs.concat({ id: "VL", sku: "T-L", price: "9.00", title: "L", selectedOptions: [{ name: "Size", value: "L" }] }) })]);
  const r = await runEngine({ source: sourceStore([tee()]), target: t });
  assert.equal(r.failed, 1);
  assert.equal(t.products[0].vs[0].price, "9.00");
  assert.ok(r.logs.some((l) => /translated/.test(l) && /same handle/.test(l)));
});
for (const [name, src, tgt, ok] of [
  ["vendor agrees", { vendor: "Acme" }, { vendor: "acme" }, true],
  ["product type agrees", { productType: "Mugs" }, { productType: "Mugs" }, true],
  ["barcode agrees", { barcode: "123" }, { barcode: "123" }, true],
  ["barcodes differ", { barcode: "123", vendor: "Acme" }, { barcode: "456", vendor: "Acme" }, false],
  ["nothing agrees", { vendor: "A" }, { vendor: "B" }, false],
]) {
  test(`sync: a renamed single-SKU product, ${name}`, async () => {
    const t = targetStore([has("T1", "tasse", "Tasse", "MUG", "1.00", tgt)]);
    const r = await runEngine({ source: sourceStore([mug(src)]), target: t });
    assert.equal(t.products[0].vs[0].price, ok ? "10.00" : "1.00");
    assert.equal(r.failed, ok ? 0 : 1);
  });
}
