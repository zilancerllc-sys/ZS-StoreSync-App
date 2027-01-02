// M5: a product is never left on sale half made.
import test from "node:test";
import assert from "node:assert/strict";
import { product, productLinks, variant, sourceStore, targetStore, runEngine } from "./helpers/engine-harness.mjs";

const mug = product({ id: "S1", handle: "red-mug", title: "Red Mug", variants: [variant({ sku: "MUG", price: "10.00" })] });
const source = () => sourceStore([mug]);
const ticks = async (n = 400) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

test("a product goes live only after its variants are in", async () => {
  const seen = [];
  const t = targetStore([]);
  const create = t.graphql.bind(t);
  t.graphql = async (q, o) => {
    const r = await create(q, o);
    if (t.products[0]) seen.push(`${t.products[0].status} ${t.products[0].vs[0].price}`);
    return r;
  };
  const made = [];
  const r = await runEngine({ source: source(), target: t, mode: "migrate", onCreated: (g) => made.push(g) });
  assert.ok(!seen.includes("ACTIVE 0.00"), seen.join(", "));
  assert.equal(t.products[0].status, "ACTIVE");
  assert.deepEqual(made, [t.products[0].id]); // recorded once
  assert.equal(r.created, 1);
  assert.equal(r.consumed, 1);
});

test("the process dies after productCreate: a recorded draft, which the next Migrate finishes", async () => {
  const t = targetStore([], { VariantsBulkUpdate: () => new Promise(() => {}) });
  const made = [];
  const links = productLinks();
  let saved = 0;
  void runEngine({ source: source(), target: t, mode: "migrate", productLinks: links, onCreated: (g) => made.push(g), saveCreated: async () => saved++ });
  await ticks();
  assert.equal(t.products[0].status, "DRAFT");
  assert.deepEqual(made, [t.products[0].id]);
  assert.equal(saved, 1);
  const again = targetStore(t.products);
  const r = await runEngine({ source: source(), target: again, mode: "migrate", productLinks: links, isCreatedItem: async (g) => made.includes(g) });
  assert.deepEqual(again.show(), ["red-mug|Red Mug|MUG=10.00"]);
  assert.equal(again.products[0].status, "ACTIVE");
  assert.equal(r.updated, 1);
});

test("migrate leaves a merchant's own empty draft alone", async () => {
  const t = targetStore([{ id: "T1", handle: "red-mug", title: "Red Mug", status: "DRAFT", vs: [{ id: "V1", sku: "", price: "0.00", selectedOptions: [] }] }]);
  const r = await runEngine({ source: source(), target: t, mode: "migrate", isCreatedItem: async () => false });
  assert.deepEqual(t.show(), ["red-mug|Red Mug|-=0.00"]);
  assert.equal(r.skipped, 1);
});

test("productCreate without an answer: the product it did make is found, recorded and kept a draft", async () => {
  const t = targetStore([]);
  const real = t.graphql.bind(t);
  t.graphql = async (q, o) => {
    const r = await real(q, o);
    if (/mutation CreateProduct/.test(q)) throw new Error("fetch failed");
    return r;
  };
  const made = [];
  const r = await runEngine({ source: source(), target: t, mode: "migrate", onCreated: (g) => made.push(g) });
  assert.deepEqual(made, [t.products[0].id]);
  assert.equal(t.products[0].status, "DRAFT");
  assert.equal(r.failed, 1);
});

test("sync: a draft here doesn't go live when its variants are refused", async () => {
  const t = targetStore([{ id: "T1", handle: "red-mug", title: "Red Mug", status: "DRAFT", vs: [{ id: "V1", sku: "", price: "0.00", selectedOptions: [] }] }], {
    VariantsBulkUpdate: { productVariantsBulkUpdate: { userErrors: [{ field: ["variants"], message: "Price is invalid" }] } },
  });
  const r = await runEngine({ source: source(), target: t });
  assert.equal(t.products[0].status, "DRAFT");
  assert.equal(r.failed, 1);
});

test("sync: a draft here goes live once its variants are in", async () => {
  const t = targetStore([{ id: "T1", handle: "red-mug", title: "Red Mug", status: "DRAFT", vs: [{ id: "V1", sku: "", price: "0.00", selectedOptions: [] }] }]);
  const r = await runEngine({ source: source(), target: t });
  assert.equal(t.products[0].status, "ACTIVE");
  assert.deepEqual(t.show(), ["red-mug|Red Mug|MUG=10.00"]);
  assert.equal(r.updated, 1);
});
