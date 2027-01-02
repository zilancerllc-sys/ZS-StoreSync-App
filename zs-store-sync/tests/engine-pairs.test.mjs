// Noted pairs (ProductLink) that are wrong, or no longer right.
import test from "node:test";
import assert from "node:assert/strict";
import { client, load, product, productLinks, runEngine, sourceStore, stub, targetStore, variant } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const one = (id, handle, title, sku, o = {}) => product({ id, handle, title, variants: [variant({ sku, price: "10.00" })], ...o });
const has = (id, handle, title, sku, o = {}) => ({ id, handle, title, status: "ACTIVE", vs: [{ id: `v-${id}`, sku, price: "55.00", title: "Default Title", selectedOptions: [] }], ...o });
const show = (t) => t.show().map((s) => s.replace(/=.*/, ""));
const sync = (source, target, links, o = {}) => runEngine({ source: sourceStore(source), target, productLinks: links, ...o });

// ── a pair that was only found ──────────────────────────────────────────────
test("the merchant's own product, put back after the first sync, isn't overwritten a second time", async () => {
  const t = targetStore([has("T1", "gift-card-box", "Own Box", "OWN-1")]);
  const links = productLinks();
  const source = [one("S9", "gift-card-box", "Gift box", "SRC-1")];
  await sync(source, t, links);
  assert.equal(links.rows[0].created, false);
  Object.assign(t.products[0], has("T1", "my-own-box", "Own Box", "OWN-1")); // by hand in Shopify
  for (let i = 0; i < 2; i++) await sync(source, t, links);
  assert.deepEqual(show(t), ["my-own-box|Own Box|OWN-1", "gift-card-box|Gift box|SRC-1"]);
  assert.deepEqual([links.rows[0].targetGid, links.rows[0].created], [t.products[1].id, true]);
});
test("the same without SKUs: not sure, so nothing is written and it is said", async () => {
  const t = targetStore([has("T1", "my-own-box", "Own Box", "")]);
  const r = await sync([one("S9", "gift-card-box", "Gift box", "")], t, productLinks([{ sourceGid: "S9", targetGid: "T1", created: false }]));
  assert.deepEqual(show(t), ["my-own-box|Own Box|-"]);
  assert.equal(r.failed, 1);
  assert.match(r.logs.join("\n"), /another handle and title[\s\S]*gift-card-box/);
});
test("a copy the app made, renamed on the source, stays the copy; with other SKUs as well it is left alone and reported", async () => {
  for (const [sku, want, failed] of [["", ["new|New name|-"], 0], ["A", ["old|Old name|B"], 1]]) {
    const t = targetStore([has("T1", "old", "Old name", sku && "B")]);
    const r = await sync([one("S1", "new", "New name", sku)], t, productLinks([{ sourceGid: "S1", targetGid: "T1", created: true }]));
    assert.deepEqual(show(t), want);
    assert.equal(r.failed, failed);
  }
});

// ── the source's handle is on another product here ──────────────────────────
test("paired with an archived old copy while the real one has the handle: the real one is used", async () => {
  const t = targetStore([has("T1", "mug-old", "Mug", "MUG", { status: "ARCHIVED" }), has("T2", "mug", "Mug", "MUG")]);
  const links = productLinks([{ sourceGid: "S2", targetGid: "T1", created: false }]);
  const r = await sync([one("S2", "mug", "Mug", "MUG")], t, links);
  assert.deepEqual(t.show(), ["mug-old|Mug|MUG=55.00", "mug|Mug|MUG=10.00"]);
  assert.equal(links.rows[0].targetGid, "T2");
  assert.equal(r.failed, 0);
});
test("the one with the handle fits less well: nothing is written, and it is said", async () => {
  const t = targetStore([has("T1", "mug-old", "Mug", "MUG"), has("T2", "mug", "Something else", "X")]);
  const r = await sync([one("S2", "mug", "Mug", "MUG")], t, productLinks([{ sourceGid: "S2", targetGid: "T1", created: true }]));
  assert.deepEqual(t.show(), ["mug-old|Mug|MUG=55.00", "mug|Something else|X=55.00"]);
  assert.equal(r.failed, 1);
});
test("Shopify refuses the product update: its variants aren't sent either", async () => {
  const t = targetStore([has("T1", "mug", "Mug", "MUG")], { UpdateProduct: () => ({ productUpdate: { userErrors: [{ field: ["title"], message: "no" }] } }) });
  const r = await sync([one("S2", "mug", "New mug", "MUG")], t, productLinks());
  assert.deepEqual(t.show(), ["mug|Mug|MUG=55.00"]);
  assert.equal(r.failed, 1);
});

// ── two source stores ───────────────────────────────────────────────────────
const OWN = "own.myshopify.com";
const A = "a.myshopify.com";
const B = "b.myshopify.com";
async function realLinks(o = {}) {
  const db = memoryDb({
    productLink: { unique: [["shop", "sourceShop", "sourceGid"]], rows: o.links || [] },
    jobCreatedItem: { rows: o.items || [] },
    migrationJob: { rows: o.jobs || [] },
    storeConnection: { rows: [A, B].map((s) => ({ id: s, ownerShop: OWN, sourceShop: s, codeVerified: !(o.off || []).includes(s) })) },
  });
  const M = await load("lib/product-links.server.js");
  return { db, of: (sourceShop) => M.productLinks(db, { shop: OWN, sourceShop }) };
}
for (const [name, o] of [
  ["noted", { links: [{ id: "l", shop: OWN, sourceShop: A, sourceGid: "S1", targetGid: "T1", created: true, updatedAt: new Date() }] }],
  ["known from the run that made it", { items: [{ id: "i", shop: OWN, gid: "T1", jobId: "J" }], jobs: [{ id: "J", shop: OWN, sourceShop: A }] }],
]) {
  test(`a copy of one source store isn't overwritten by another one's product with its handle (${name})`, async () => {
    const t = targetStore([has("T1", "mug", "Mug", "MUG-A")]);
    const { db, of } = await realLinks(o);
    const r = await sync([one("S1", "mug", "Another mug", "MUG-B")], t, of(B));
    assert.deepEqual(t.show(), ["mug|Mug|MUG-A=55.00"]);
    assert.equal(r.failed, 1);
    assert.match(r.logs.join("\n"), /a\.myshopify\.com/);
    // its own source store still syncs it, and so does B once A is disconnected
    assert.equal((await sync([one("S1", "mug", "Mug", "MUG-A")], t, of(A))).failed, 0);
    db.tables.storeConnection[0].codeVerified = false;
    assert.equal((await sync([one("S1", "mug", "Another mug", "MUG-B")], t, of(B))).failed, 0);
  });
}

// ── pairs are forgotten ─────────────────────────────────────────────────────
const G = "gid://shopify/Product/1";
const pairsAnd = (more) => memoryDb({
  productLink: { rows: [
    { id: "1", shop: OWN, sourceShop: A, sourceGid: "S1", targetGid: G },
    { id: "2", shop: OWN, sourceShop: B, sourceGid: "S2", targetGid: "gid://shopify/Product/2" },
    { id: "3", shop: "other", sourceShop: A, sourceGid: "S1", targetGid: G },
  ] },
  ...more,
});
const left = (db) => db.tables.productLink.map((r) => r.id).join();
const until = async (ok) => { for (const end = Date.now() + 10000; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 0)); };

test("disconnecting a source store forgets its pairs only", async () => {
  const C = await load("connection.server.js");
  for (const run of [() => C.disconnectSource(OWN, A), () => C.revokePullingStore(A, "c")]) {
    const db = (stub.db = pairsAnd({
      storeConnection: { rows: [{ id: "c", ownerShop: OWN, sourceShop: A, codeVerified: true }] },
      syncSchedule: {}, pendingProductSync: {}, liveInventorySync: {}, pendingInventorySync: {}, migrationJob: {},
    }));
    await run();
    assert.equal(left(db), "2,3");
  }
});
test("Undo and a sync backup that is put back forget the pair of that product", async () => {
  const run = { id: "J", shop: OWN, sourceShop: A, mode: "sync", status: "completed", createdAt: new Date() };
  const tables = () => ({ migrationJob: { rows: [{ ...run }] }, mediaLink: {},
    jobCreatedItem: { rows: [{ id: "i", shop: OWN, jobId: "J", gid: G }] },
    syncBackup: { rows: [{ id: "b", shop: OWN, jobId: "J", kind: "product", gid: G, label: "Box", restoredAt: null, snapshotJson: "{}", dataJson: "{}" }] } });
  const admin = client({});
  admin.graphql = async () => ({ json: async () => ({ data: { productDelete: { deletedProductId: G, userErrors: [] } } }) });
  stub.admin = async () => ({ admin });
  const U = await load("undo.server.js");
  const R = await load("backup.server.js");
  for (const start of [() => U.startUndoJob(OWN, "J"), () => R.startRestoreJob(OWN, "J")]) {
    const db = (stub.db = pairsAnd(tables()));
    assert.ok((await start()).jobId);
    await until(() => db.tables.migrationJob[1].status !== "running");
    assert.equal(left(db), "2,3");
  }
});
