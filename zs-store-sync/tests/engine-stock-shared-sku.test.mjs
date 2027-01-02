// Two variants with one SKU never write their stock to the same variant here.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, load, runEngine, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const OWN = "own.myshopify.com";
const SRC = "src.myshopify.com";
const live = await load("live-inventory.server.js");
const size = (v) => [{ name: "Size", value: v }];
const level = (loc, n) => conn([{ location: { id: loc, name: "Main" }, quantities: [{ name: "available", quantity: n }] }]);
// { n, sku, barcode, handle, size, qty }
const matching = (list, q) => list.filter((v) => (v.sku && q.includes(`sku:"${v.sku}"`)) || (v.barcode && q.includes(`barcode:"${v.barcode}"`)));

function setup(src, here) {
  const source = client({
    LiveSourceItems: ({ ids }) => ({ nodes: ids.map((id) => {
      const v = src.find((x) => id.endsWith(`/${x.n}`));
      return { id, sku: v.sku, tracked: true, variants: { nodes: [{ barcode: v.barcode, displayName: `${v.handle} ${v.size}`, title: v.size, selectedOptions: size(v.size), product: { handle: v.handle } }] }, inventoryLevels: level("LS", v.qty) };
    }) }),
    LiveSourceVariants: ({ q }) => ({ productVariants: conn(matching(src, q).map((v) => ({ id: `S${v.n}`, sku: v.sku, barcode: v.barcode }))) }),
  });
  const target = client({
    LiveTargetVariants: ({ q }) => ({ productVariants: conn(matching(here, q).map((v) => ({
      id: `V${v.n}`, sku: v.sku, barcode: v.barcode, title: v.size, selectedOptions: size(v.size), product: { handle: v.handle },
    }))) }),
    LiveTargetStock: ({ ids }) => ({ nodes: ids.map((id) => {
      const v = here.find((x) => `V${x.n}` === id);
      return { id, inventoryItem: { id: `t${v.n}`, tracked: true, inventoryLevels: level("LT", v.qty) } };
    }) }),
    LiveSet: ({ input }) => {
      for (const x of input.quantities) here.find((v) => `t${v.n}` === x.inventoryItemId).qty = x.quantity;
      return { inventorySetQuantities: { userErrors: [] } };
    },
  });
  const key = { unique: [["ownerShop", "sourceShop", "inventoryItemId"]] };
  const db = memoryDb({
    liveInventorySync: { rows: [{ id: "L1", ownerShop: OWN, sourceShop: SRC, enabled: true, pausedAt: null, locationMapJson: '{"LS":"LT"}', maxZeroPerBatch: 20, maxUnitChange: 1000, lastSummary: null, activityJson: "[]" }] },
    pendingInventorySync: { ...key, defaults: () => ({ attempts: 0, notBefore: null, createdAt: new Date(Date.now() - 60000) }) },
    inFlightInventorySync: { ...key, defaults: () => ({ claimedAt: new Date() }) },
    storeConnection: { rows: [{ id: "c", ownerShop: OWN, sourceShop: SRC, codeVerified: true }] },
    subscription: { rows: [{ id: "s", shop: OWN, plan: "pro", periodStart: new Date(), usageJson: "{}", status: "active" }] },
    syncSchedule: {}, merchantContact: {},
  });
  db.$queryRaw = async (sql, ids) => {
    if (!/DELETE FROM/.test(sql[0])) return db.tables.liveInventorySync;
    const hit = db.tables.pendingInventorySync.filter((r) => ids.includes(r.id)).map((r) => ({ id: r.id }));
    await db.pendingInventorySync.deleteMany({ where: { id: { in: ids } } });
    return hit;
  };
  stub.db = db;
  stub.admin = async (shop) => ({ admin: shop === SRC ? source : target });
  live.forgetLiveSourceCache();
  return {
    source, db,
    stock: () => here.map((v) => v.qty),
    change: async (n) => { await live.queueInventoryChange(SRC, String(n)); await live.runDueLiveInventory(); },
    left: () => db.tables.pendingInventorySync.length,
    told: () => JSON.parse(db.tables.liveInventorySync[0].activityJson).filter((a) => a.skipped),
  };
}

test("live stock: a SKU on two source variants, one variant here that is neither: nothing is written, said once", async () => {
  const w = setup(
    [{ n: 1, sku: "DUP", handle: "a", size: "S", qty: 3 }, { n: 2, sku: "DUP", handle: "b", size: "S", qty: 90 }],
    [{ n: 7, sku: "DUP", handle: "own", size: "S", qty: 10 }],
  );
  for (const n of [1, 2, 1, 2]) await w.change(n);
  assert.deepEqual(w.stock(), [10]);
  assert.equal(w.left(), 0);
  assert.equal(w.told().length, 1);
  assert.match(JSON.stringify(w.told()[0]), /DUP.*2 variants on the source store/);
});
test("live stock: with the same handle and options here, each goes to its own", async () => {
  const w = setup(
    [{ n: 1, sku: "DUP", handle: "a", size: "S", qty: 3 }, { n: 2, sku: "DUP", handle: "a", size: "M", qty: 90 }, { n: 3, sku: "DUP", handle: "b", size: "S", qty: 55 }],
    [{ n: 7, sku: "DUP", handle: "a", size: "M", qty: 10 }, { n: 8, sku: "DUP", handle: "a", size: "S", qty: 10 }],
  );
  for (const n of [1, 2, 3]) await w.change(n);
  assert.deepEqual(w.stock(), [90, 3]);
});
test("live stock: the same for a shared barcode, and for a barcode whose variant here belongs to another SKU", async () => {
  let w = setup(
    [{ n: 1, sku: "", barcode: "99", handle: "a", size: "S", qty: 3 }, { n: 2, sku: "", barcode: "99", handle: "b", size: "S", qty: 90 }],
    [{ n: 7, sku: "", barcode: "99", handle: "own", size: "S", qty: 10 }],
  );
  for (const n of [1, 2]) await w.change(n);
  assert.deepEqual(w.stock(), [10]);
  w = setup(
    [{ n: 1, sku: "X", barcode: "99", handle: "a", size: "S", qty: 3 }, { n: 2, sku: "Y", barcode: "5", handle: "b", size: "S", qty: 90 }],
    [{ n: 7, sku: "Y", barcode: "99", handle: "b", size: "S", qty: 10 }],
  );
  for (const n of [2, 1]) await w.change(n);
  assert.deepEqual(w.stock(), [90]);
});
test("live stock: unique SKUs work as before, with one extra read for ten items", async () => {
  const src = Array.from({ length: 10 }, (_, i) => ({ n: i + 1, sku: `U${i + 1}`, handle: `h${i}`, size: "S", qty: 4 }));
  const w = setup(src, src.map((v) => ({ ...v, handle: `other-${v.n}`, qty: 9 })));
  for (const v of src) await live.queueInventoryChange(SRC, String(v.n));
  await live.runDueLiveInventory();
  assert.deepEqual(w.stock(), Array(10).fill(4));
  assert.equal(w.source.sent("LiveSourceVariants").length, 1);
});

// ── the Stock levels step ───────────────────────────────────────────────────
function step(src, here) {
  const loc = (id) => ({ locations: conn([{ id, name: "Main" }]) });
  const answer = (pick) => ({ graphql: async (q, { variables } = {}) => ({ json: async () => ({ data: pick(q, variables) || {} }) }) });
  const writes = [];
  const source = answer((q) => (/inventoryItems\(/.test(q)
    ? { inventoryItems: conn(src.map((v, i) => ({ id: `I${i}`, tracked: true, variants: { nodes: [{ title: v.title, sku: v.sku, product: { handle: "tee", title: "Tee" } }] }, inventoryLevels: level("LS", v.qty) }))) }
    : /locations\(/.test(q) && loc("LS")));
  const target = answer((q, v) => {
    if (/inventorySetQuantities/.test(q)) writes.push(...v.input.quantities.map((x) => [x.inventoryItemId, x.quantity]));
    if (/productByHandle/.test(q)) return { productByHandle: { variants: conn(here.map((x) => ({ title: x.title, sku: x.sku, inventoryItem: { id: x.id, tracked: true } }))) } };
    return /locations\(/.test(q) && loc("LT");
  });
  return { writes, go: () => runEngine({ source, target, types: ["inventory"], mode: "sync" }) };
}
test("Stock levels: two source variants with one SKU, one variant here: not written, counted as failed, said once", async () => {
  const s = step([{ title: "Red", sku: "DUP", qty: 3 }, { title: "Blue", sku: "DUP", qty: 90 }], [{ id: "T1", title: "Crimson", sku: "DUP" }]);
  const r = await s.go();
  assert.deepEqual(s.writes, []);
  assert.equal(r.failed, 2);
  assert.equal(r.logs.filter((l) => /DUP/.test(l)).length, 1);
});
test("Stock levels: a variant that has its own match here isn't also written by SKU", async () => {
  const s = step([{ title: "Red", sku: "A", qty: 3 }, { title: "Blue", sku: "B", qty: 90 }], [{ id: "T1", title: "Blue", sku: "A" }]);
  await s.go();
  assert.deepEqual(s.writes, [["T1", 90]]);
});
