// S2 + M1: a stock change is never lost: not to one bad item, not to a store
// that doesn't answer, not to a server that stops, not to a safety pause.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const OWN = "own.myshopify.com";
const SRC = "src.myshopify.com";
const LOC = [{ id: "LS" }];
const HERE = [{ id: "LT" }];
const live = await load("live-inventory.server.js");

function setup({ items, from, to, maxZero = 20 }) {
  const w = { src: {}, here: {}, down: false, gone: new Set(), bad: new Set(), calls: 0 };
  for (let i = 1; i <= items; i++) Object.assign(w, { src: { ...w.src, [i]: to }, here: { ...w.here, [i]: from } });
  const source = client({
    LiveSourceVariants: ({ q }) => ({ productVariants: conn([...q.matchAll(/SKU(\d+)/g)].map((m) => ({ id: `S${m[1]}`, sku: m[0] }))) }),
    LiveSourceItems: ({ ids }) => {
      if (w.down) throw new Error("fetch failed");
      return {
        nodes: ids.map((id) => {
          const k = id.split("/").pop();
          if (w.gone.has(k)) return null;
          return { id, sku: `SKU${k}`, tracked: true, variants: { nodes: [{ displayName: `Item ${k}` }] }, inventoryLevels: conn([{ location: { id: "LS" }, quantities: [{ name: "available", quantity: w.src[k] }] }]) };
        }),
      };
    },
  });
  const target = client({
    LiveTargetVariants: ({ q }) => {
      return { productVariants: conn([...q.matchAll(/SKU(\d+)/g)].map(([sku, k]) => ({ id: `v${k}`, sku }))) };
    },
    LiveTargetStock: ({ ids }) => ({
      nodes: ids.map((id) => ({ id, inventoryItem: { id: `t${id.slice(1)}`, tracked: true, inventoryLevels: conn([{ location: { id: "LT" }, quantities: [{ name: "available", quantity: w.here[id.slice(1)] }] }]) } })),
    }),
    LiveSet: async ({ input }) => {
      w.calls++;
      if (w.hang) await new Promise(() => {});
      if (input.quantities.some((x) => w.bad.has(x.inventoryItemId.slice(1)))) {
        return { inventorySetQuantities: { userErrors: [{ field: null, message: "The specified inventory item is not stocked at the location." }] } };
      }
      for (const x of input.quantities) w.here[x.inventoryItemId.slice(1)] = x.quantity;
      return { inventorySetQuantities: { userErrors: [] } };
    },
  });
  const db = memoryDb({
    liveInventorySync: { rows: [{ id: "L1", ownerShop: OWN, sourceShop: SRC, enabled: true, pausedAt: null, locationMapJson: '{"LS":"LT"}', maxZeroPerBatch: maxZero, maxUnitChange: 1000, lastSummary: null, activityJson: "[]" }] },
    pendingInventorySync: { unique: [["ownerShop", "sourceShop", "inventoryItemId"]], defaults: () => ({ attempts: 0, notBefore: null, createdAt: new Date(Date.now() - 60000) }) },
    inFlightInventorySync: { unique: [["ownerShop", "sourceShop", "inventoryItemId"]], defaults: () => ({ claimedAt: new Date() }) },
    storeConnection: { rows: [{ id: "c", ownerShop: OWN, sourceShop: SRC, codeVerified: true }] },
    subscription: { rows: [{ id: "s", shop: OWN, plan: "pro", periodStart: new Date(), usageJson: "{}", status: "active" }] },
    syncSchedule: {}, merchantContact: {},
  });
  db.$queryRaw = async (sql, arg) => {
    if (/DELETE FROM "PendingInventorySync"/.test(sql[0])) {
      const hit = db.tables.pendingInventorySync.filter((r) => arg.includes(r.id)).map((r) => ({ id: r.id }));
      await db.pendingInventorySync.deleteMany({ where: { id: { in: arg } } });
      return hit;
    }
    return db.tables.liveInventorySync;
  };
  stub.db = db;
  stub.admin = async (shop) => ({ admin: shop === SRC ? source : target });
  live.forgetLiveSourceCache();
  Object.assign(w, {
    db,
    queue: async (a, b) => { for (let i = a; i <= b; i++) await live.queueInventoryChange(SRC, String(i)); },
    // let the waiting retries be due now
    later: () => db.tables.pendingInventorySync.forEach((r) => { r.notBefore = null; }),
    left: () => db.tables.pendingInventorySync.length + db.tables.inFlightInventorySync.length,
    wrong: () => Object.keys(w.src).filter((k) => w.src[k] !== w.here[k]),
    activity: () => JSON.parse(db.tables.liveInventorySync[0].activityJson),
  });
  return w;
}

test("60 changes are written and the queue is empty", async () => {
  const w = setup({ items: 60, from: 9, to: 3 });
  await w.queue(1, 60);
  await live.runDueLiveInventory();
  assert.deepEqual([w.wrong(), w.left(), w.calls], [[], 0, 1]);
});

test("one item that can't be written doesn't hold back the other 59; it is retried, then given up with a reason", async () => {
  const w = setup({ items: 60, from: 9, to: 3 });
  w.bad.add("7");
  await w.queue(1, 60);
  await live.runDueLiveInventory();
  assert.deepEqual(w.wrong(), ["7"]);
  assert.ok(w.calls < 20, `${w.calls} calls`);
  assert.equal(w.left(), 1);
  assert.ok(w.db.tables.pendingInventorySync[0].notBefore > new Date());
  assert.ok(w.activity().some((a) => a.label === "Item 7" && /not stocked/.test(a.error)));
  for (let i = 0; i < 8; i++) { w.later(); await live.runDueLiveInventory(); }
  assert.equal(w.left(), 0);
  assert.ok(w.activity().some((a) => a.label === "Item 7" && /gave up/i.test(a.error)));
});

test("the source store doesn't answer for a while: the changes wait and are written later", async () => {
  const w = setup({ items: 10, from: 5, to: 1 });
  await w.queue(1, 10);
  w.down = true;
  await live.runDueLiveInventory();
  w.later();
  await live.runDueLiveInventory();
  assert.equal(w.left(), 10);
  w.down = false;
  w.later();
  await live.runDueLiveInventory();
  assert.deepEqual([w.wrong(), w.left()], [[], 0]);
});

test("an item deleted on the source store is not retried", async () => {
  const w = setup({ items: 1, from: 5, to: 1 });
  w.gone.add("1");
  await w.queue(1, 1);
  await live.runDueLiveInventory();
  assert.equal(w.left(), 0);
});

test("the server stops in the middle of a batch: the next one picks it up", async () => {
  const w = setup({ items: 5, from: 5, to: 1 });
  await w.queue(1, 5);
  w.hang = true;
  const settings = await live.getLiveSettings(OWN, SRC);
  void live.drainLivePair(settings, new Date());
  for (let i = 0; i < 300; i++) await new Promise((r) => setImmediate(r));
  assert.equal(w.left(), 5); // still written down somewhere
  w.hang = false;
  w.db.tables.inFlightInventorySync.forEach((r) => { r.claimedAt = new Date(Date.now() - 20 * 60000); });
  await live.runDueLiveInventory();
  w.later();
  await live.runDueLiveInventory();
  assert.deepEqual([w.wrong(), w.left()], [[], 0]);
});

test("a safety pause keeps the blocked changes and the ones that come after it", async () => {
  const w = setup({ items: 40, from: 4, to: 0 });
  await w.queue(1, 30);
  await live.runDueLiveInventory();
  assert.ok(w.db.tables.liveInventorySync[0].pausedAt);
  assert.equal(w.wrong().length, 40);
  await w.queue(31, 40);
  await live.runDueLiveInventory(); // a tick while paused
  assert.equal(w.left(), 40);
  const r = await live.saveLiveSettings({ ownerShop: OWN, sourceShop: SRC, enabled: true, locationMap: { LS: "LT" }, guards: { maxZeroPerBatch: 100, maxUnitChange: 1000 }, sourceLocations: LOC, targetLocations: HERE });
  assert.deepEqual(r, { ok: true });
  await live.runDueLiveInventory();
  assert.deepEqual([w.wrong(), w.left()], [[], 0]);
});

test("turning live stock sync off empties the queue", async () => {
  const w = setup({ items: 3, from: 4, to: 1 });
  await w.queue(1, 3);
  await live.saveLiveSettings({ ownerShop: OWN, sourceShop: SRC, enabled: false, locationMap: { LS: "LT" }, guards: {}, sourceLocations: LOC, targetLocations: HERE });
  assert.equal(w.left(), 0);
});
