// Live stock: many similar SKUs, resume after a real sell-out, a source store
// that is gone, shared SKUs, drafts with the same SKU, a server that is too slow.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const live = await load("live-inventory.server.js");
const OWN = "own.myshopify.com";
const SRC = "src.myshopify.com";
const level = (loc, n) => conn([{ location: { id: loc }, quantities: [{ name: "available", quantity: n }] }]);
const mk = (n, o = {}) => ({ n, sku: `SKU${n}`, handle: `h${n}`, qty: 5, status: "ACTIVE", ...o });
const many = (n, sku) => Array.from({ length: n }, (_, i) => ({ id: `z${i}`, sku: `${sku}-${i}`, product: { handle: "zz", status: "ACTIVE" } }));

// S: source variants, T: the ones here. similar(q, store): extra search hits.
function setup(S, T, { maxZero = 20, similar = () => [] } = {}) {
  const w = { S, T, calls: {}, noToken: false };
  const count = (k, f) => (a) => { w.calls[k] = (w.calls[k] || 0) + 1; return f(a); };
  const find = (list, store) => ({ q, cursor }, query) => {
    const size = Number(/productVariants\(first: (\d+)/.exec(query)[1]);
    const all = [...similar(q, store), ...list.filter((v) => q.includes(`"${v.sku}"`)).map((v) => ({ id: `${store}v${v.n}`, sku: v.sku, title: "x", selectedOptions: [{ name: "Title", value: "Default Title" }], product: { handle: v.handle, status: v.status }, ...(store === "t" ? stockOf([`tv${v.n}`]).nodes[0] : {}) }))];
    const a = Number(cursor || 0);
    w.calls[store + "Find"] = (w.calls[store + "Find"] || 0) + 1;
    return { productVariants: { nodes: all.slice(a, a + size), pageInfo: { hasNextPage: a + size < all.length, endCursor: String(a + size) } } };
  };
  const source = client({
    LiveSourceItems: count("items", ({ ids }) => {
      if (w.down?.(ids)) throw new Error("fetch failed");
      return { nodes: ids.map((id) => {
        const v = S.find((x) => id.endsWith(`/${x.n}`));
        return { id, sku: v.sku, tracked: true, variants: { nodes: [{ displayName: `Item ${v.n}`, selectedOptions: [{ name: "Title", value: "Default Title" }], product: { handle: v.handle, status: v.status } }] }, inventoryLevels: level("LS", v.qty) };
      }) };
    }),
    LiveSourceVariants: find(S, "s"),
  });
  const target = client({
    LiveTargetVariants: find(T, "t"),
    LiveTargetStock: count("stock", ({ ids }) => w.gate?.() || stockOf(ids)),
    LiveSet: count("set", ({ input }) => {
      if (w.failSet) throw new Error("fetch failed");
      for (const x of input.quantities) T.find((v) => `i${v.n}` === x.inventoryItemId).qty = x.quantity;
      return { inventorySetQuantities: { userErrors: [] } };
    }),
  });
  const stockOf = (ids) => ({ nodes: ids.map((id) => {
    const v = T.find((x) => `tv${x.n}` === id);
    return { id, inventoryItem: { id: `i${v.n}`, tracked: true, inventoryLevels: level("LT", v.qty) } };
  }) });
  w.stockOf = stockOf;
  const key = { unique: [["ownerShop", "sourceShop", "inventoryItemId"]] };
  const db = memoryDb({
    liveInventorySync: { rows: [{ id: "L1", ownerShop: OWN, sourceShop: SRC, enabled: true, pausedAt: null, approvedAt: null, sourceDownSince: null, sourceDownMailAt: null, sharedSkuMailAt: null, locationMapJson: '{"LS":"LT"}', maxZeroPerBatch: maxZero, maxUnitChange: 1000, lastSummary: null, activityJson: "[]" }] },
    pendingInventorySync: { ...key, defaults: () => ({ attempts: 0, notBefore: null, createdAt: new Date(Date.now() - 60000) }) },
    inFlightInventorySync: { ...key, defaults: () => ({ claimedAt: new Date() }) },
    storeConnection: { rows: [{ id: "c", ownerShop: OWN, sourceShop: SRC, codeVerified: true }] },
    subscription: { rows: [{ id: "s", shop: OWN, plan: "pro", periodStart: new Date(), usageJson: "{}", status: "active" }] },
    syncSchedule: {}, merchantContact: { rows: [{ id: "m", shop: OWN, email: "x@example.com" }] },
  });
  db.$queryRaw = async (sql, ids) => {
    if (!/DELETE FROM/.test(sql[0])) return db.tables.liveInventorySync.map((r) => ({ ...r }));
    const hit = db.tables.pendingInventorySync.filter((r) => ids.includes(r.id)).map((r) => ({ id: r.id }));
    await db.pendingInventorySync.deleteMany({ where: { id: { in: ids } } });
    return hit;
  };
  stub.db = db;
  stub.admin = async (shop) => {
    if (shop === SRC && w.noToken) throw new Error("Could not find a session");
    return { admin: shop === SRC ? source : target };
  };
  live.forgetLiveSourceCache();
  return Object.assign(w, {
    db,
    row: () => db.tables.liveInventorySync[0],
    act: () => JSON.parse(db.tables.liveInventorySync[0].activityJson),
    queued: () => db.tables.pendingInventorySync,
    queue: async (list = S) => { for (const v of list) await live.queueInventoryChange(SRC, String(v.n)); },
    round: async () => {
      db.tables.pendingInventorySync.forEach((r) => { r.notBefore = null; });
      await live.runDueLiveInventory();
    },
  });
}

// ── M2 ──────────────────────────────────────────────────────────────────────
test("a SKU with 120 similar ones here is written at the first try, without reading their stock", async () => {
  const w = setup([mk(1, { sku: "TEE", qty: 1 })], [mk(1, { sku: "TEE" })], { similar: (q, s) => (s === "t" ? many(120, "TEE") : []) });
  await w.queue();
  await w.round();
  assert.equal(w.T[0].qty, 1);
  assert.deepEqual([w.calls.tFind, w.calls.stock], [1, 1]);
});
for (const store of ["s", "t"]) {
  test(`a SKU with more similar ones than can be listed (${store}) doesn't hold back the nine read with it`, async () => {
    const S = [mk(1, { sku: "TEE", qty: 1 }), ...Array.from({ length: 9 }, (_, i) => mk(i + 2, { qty: 1 }))];
    const w = setup(S, S.map((v) => ({ ...v, qty: 5 })), { similar: (q, s) => (s === store && q.includes('"TEE"') ? many(5001, "TEE") : []) });
    await w.queue();
    await w.round();
    assert.deepEqual(w.T.map((v) => v.qty), [5, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    assert.equal(w.queued().length, 1); // tried again, said once
    await w.round();
    assert.equal(w.act().filter((a) => a.error).length, 1);
  });
}
test("100 changes in one tick: at most five reads for ten of them", async () => {
  const S = Array.from({ length: 100 }, (_, i) => mk(i + 1, { qty: 4 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  await w.queue();
  await w.round();
  assert.ok(w.T.every((v) => v.qty === 4));
  assert.deepEqual(w.calls, { items: 10, sFind: 10, tFind: 10, stock: 10, set: 1 });
});

// ── M3 ──────────────────────────────────────────────────────────────────────
test("a real sell-out: after the one-time approval it is copied, later ones are checked again", async () => {
  const S = Array.from({ length: 25 }, (_, i) => mk(i + 1, { qty: 0 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  assert.match((await live.approveLiveChanges(OWN, SRC, 0)).error, /isn't paused/);
  await w.queue();
  await w.round();
  assert.ok(w.row().pausedAt);
  for (const bad of [undefined, null, "", "abc", -1]) assert.match((await live.approveLiveChanges(OWN, SRC, bad)).error, /still being counted/);
  assert.deepEqual(await live.approveLiveChanges(OWN, SRC, "25"), { ok: true, queued: 25 });
  assert.equal(w.row().pausedAt, null);
  await w.round();
  assert.deepEqual([w.T.filter((v) => v.qty).length, w.queued().length, w.row().pausedAt], [0, 0, null]);
  // a new drop to zero after that isn't covered
  S.forEach((v) => { v.qty = 5; });
  await w.queue();
  await w.round();
  S.forEach((v) => { v.qty = 0; });
  await live.queueInventoryChange(SRC, "1");
  w.row().approvedAt = new Date(Date.now() - 3600000);
  await w.queue();
  await w.round();
  assert.ok(w.row().pausedAt);
});
test("an approved change that changes again before it is copied is checked again", async () => {
  const S = Array.from({ length: 25 }, (_, i) => mk(i + 1, { qty: 0 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  await w.queue();
  await w.round();
  await live.approveLiveChanges(OWN, SRC, 25);
  await new Promise((r) => setImmediate(r));
  w.row().approvedAt = new Date(Date.now() - 1);
  await w.queue();
  assert.ok(w.queued().every((r) => r.createdAt > w.row().approvedAt));
});

// what the merchant is shown, and the limit it sets
const shown = async () => {
  await live.pausedLiveChanges(OWN, SRC);
  await live.countingDone();
  return live.pausedLiveChanges(OWN, SRC);
};
test("while paused: how many changes wait and how many go to 0, counted for the whole queue, writing nothing", async () => {
  const S = Array.from({ length: 250 }, (_, i) => mk(i + 1, { qty: i < 130 ? 0 : 4 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  await w.queue();
  await w.round();
  assert.deepEqual(await live.pausedLiveChanges(OWN, SRC), { waiting: 250, zeros: null, counting: true });
  assert.deepEqual(await shown(), { waiting: 250, zeros: 130, counting: false });
  const reads = w.calls.items;
  await shown(); // nothing new in the queue: not counted again
  assert.equal(w.calls.items, reads);
  assert.ok(w.T.every((v) => v.qty === 5));
  await live.approveLiveChanges(OWN, SRC, 130);
  for (let i = 0; i < 4; i++) await w.round();
  assert.deepEqual([w.T.filter((v) => v.qty === 0).length, w.T.filter((v) => v.qty === 4).length, w.row().pausedAt, w.row().approvedZeros], [130, 120, null, 0]);
});
test("the source store is zeroed by mistake after the approval: paused again, with the reason, over the batches", async () => {
  const S = Array.from({ length: 150 }, (_, i) => mk(i + 1, { qty: i ? 4 : 2005 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  await w.queue();
  await w.round();
  assert.match(w.row().pauseReason, /2000 units/);
  assert.equal((await shown()).zeros, 0);
  await live.approveLiveChanges(OWN, SRC, 0);
  S.forEach((v) => { v.qty = 0; }); // no webhook yet
  await w.round();
  assert.match(w.row().pauseReason, /^100 variants would drop to 0 now, more than the 0 left/);
  assert.ok(w.T.every((v) => v.qty === 5));
  assert.deepEqual([w.row().approvedAt, w.row().approvedZeros, w.queued().length], [null, null, 150]);
});
test("the confirmed number counts over all batches, and a refused write gives its share back", async () => {
  const S = Array.from({ length: 150 }, (_, i) => mk(i + 1, { qty: 0 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  await w.queue();
  await w.round();
  await live.approveLiveChanges(OWN, SRC, 120);
  await w.round();
  assert.equal(w.row().approvedZeros, 20);
  await w.round();
  assert.match(w.row().pauseReason, /^50 variants.*the 20 left/);
  assert.equal(w.T.filter((v) => !v.qty).length, 100);
  await live.approveLiveChanges(OWN, SRC, 50);
  w.failSet = true;
  await w.round();
  assert.deepEqual([w.row().approvedZeros, w.queued().length], [50, 50]);
  w.failSet = false;
  await w.round();
  assert.deepEqual([w.row().approvedZeros, w.queued().length, w.row().pausedAt], [0, 0, null]);
});

// ── M5 ──────────────────────────────────────────────────────────────────────
test("a source store that is gone: nothing lost, said with a date, mailed once after an hour, cleared when it's back", async () => {
  const w = setup([mk(1, { qty: 0 })], [mk(1)]);
  await w.queue();
  w.noToken = true;
  for (let i = 0; i < 3; i++) await w.round();
  assert.match(w.row().lastSummary, /^Can't reach the source store since \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  assert.equal(w.row().sourceDownMailAt, null);
  w.row().sourceDownSince = new Date(Date.now() - 2 * 3600000);
  await w.round();
  const mailed = w.row().sourceDownMailAt;
  assert.ok(mailed);
  for (let i = 0; i < 60; i++) await w.round();
  assert.equal(+w.row().sourceDownMailAt, +mailed);
  assert.deepEqual([w.queued().length, w.act()], [1, []]);
  w.noToken = false;
  await w.round();
  assert.deepEqual([w.T[0].qty, w.row().sourceDownSince, w.row().sourceDownMailAt], [0, null, null]);
  assert.match(w.row().lastSummary, /^1 updated/);
});
test("the same when it has a token but no read answers; changes aren't given up after 30 tries", async () => {
  const w = setup([mk(1, { qty: 0 })], [mk(1)]);
  w.down = () => true;
  await w.queue();
  for (let i = 0; i < 40; i++) await w.round();
  assert.equal(w.queued().length, 1);
  assert.match(w.row().lastSummary, /^Can't reach/);
});
test("reads that fail again and again are said once, then the giving up", async () => {
  const S = Array.from({ length: 20 }, (_, i) => mk(i + 1, { qty: 1 }));
  const w = setup(S, S.map((v) => ({ ...v, qty: 5 })));
  w.down = (ids) => ids.some((id) => id.endsWith("/20"));
  await w.queue();
  for (let i = 0; i < 5; i++) { await w.queue(S.slice(0, 1)); await w.round(); }
  assert.equal(w.act().filter((a) => a.error || a.skipped).length, 1, JSON.stringify(w.act().filter((a) => a.error || a.skipped)));
});

// ── T9, T10: SKUs used twice ────────────────────────────────────────────────
test("60 shared SKUs: one line and one mail, the normal updates stay visible", async () => {
  const S = [];
  const T = [];
  for (let i = 0; i < 60; i++) {
    S.push(mk(i * 2 + 1, { sku: `D${i}`, handle: `a${i}` }), mk(i * 2 + 2, { sku: `D${i}`, handle: `b${i}` }));
    T.push(mk(i + 1, { sku: `D${i}`, handle: `c${i}` }));
  }
  for (let i = 0; i < 5; i++) { S.push(mk(900 + i, { qty: 1 })); T.push(mk(900 + i)); }
  const w = setup(S, T);
  let mailed;
  for (let r = 0; r < 3; r++) {
    S.slice(-5).forEach((v) => { v.qty = r + 1; });
    await w.queue([...S.slice(-5), ...S.slice(0, 90)]);
    await w.round();
    const lines = w.act().filter((a) => a.skipped);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].shared.length, 45);
    assert.equal(w.act().filter((a) => a.to != null).length, 5 * (r + 1));
    mailed ??= w.row().sharedSkuMailAt;
    assert.ok(mailed);
    assert.equal(w.row().sharedSkuMailAt, mailed);
  }
  // one of them gets its own SKU: it leaves the line
  S[1].sku = "OTHER";
  await w.queue(S.slice(0, 1));
  await w.round();
  assert.equal(w.act().find((a) => a.shared).shared.length, 44);
});
for (const status of ["DRAFT", "ARCHIVED"]) {
  for (const handle of ["tasse-rot", "red-mug"]) {
    test(`a ${status} duplicate on the source doesn't block the active product, nor write its own stock (${handle})`, async () => {
      const S = [mk(1, { sku: "MUG", handle: "red-mug", qty: 0 }), mk(2, { sku: "MUG", handle: "copy-of-red-mug", qty: 9, status })];
      const w = setup(S, [mk(1, { sku: "MUG", handle })]);
      await w.queue();
      await w.round();
      assert.equal(w.T[0].qty, 0);
      assert.ok(!w.act().some((a) => a.shared));
      await w.queue([S[1]]);
      await w.round();
      assert.equal(w.T[0].qty, 0);
    });
  }
}
test("a draft product that is the only one with its SKU is still copied", async () => {
  const w = setup([mk(1, { qty: 2, status: "DRAFT" })], [mk(1)]);
  await w.queue();
  await w.round();
  assert.equal(w.T[0].qty, 2);
});

// ── T12 ─────────────────────────────────────────────────────────────────────
test("a server that lost its claim to another one doesn't write its old value", async () => {
  const w = setup([mk(1, { qty: 3 })], [mk(1)]);
  await w.queue();
  let open;
  const held = new Promise((r) => { open = r; });
  let first = true;
  w.gate = () => {
    if (!first) return null;
    first = false;
    return held.then(() => w.stockOf(["tv1"]));
  };
  const slow = live.drainLivePair({ ...w.row() }, new Date());
  for (let i = 0; i < 300; i++) await new Promise((r) => setImmediate(r));
  w.db.tables.inFlightInventorySync.forEach((r) => { r.claimedAt = new Date(Date.now() - 16 * 60000); });
  w.S[0].qty = 1;
  await w.round();
  await w.round();
  assert.equal(w.T[0].qty, 1);
  open();
  await slow;
  assert.equal(w.T[0].qty, 1);
  assert.equal(w.queued().length, 0);
});
