// M8 + M9: restoring never loses what the product has now, and a hiccup at
// Shopify never makes it restore less.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { client, conn, load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "zs-restore-"));
process.env.BACKUP_STORE_DIR = dir;
test.after(() => rmSync(dir, { recursive: true, force: true }));
const core = await load("lib/store-backup-core.js");
const { backupStore } = await load("lib/backup-store.server.js");
const SB = await load("store-backup.server.js");
const SHOP = "own.myshopify.com";
const G = "gid://shopify/Product/1";
const MF = [
  { namespace: "custom", key: "care", type: "single_line_text_field", value: "Hand wash" },
  { namespace: "custom", key: "size", type: "single_line_text_field", value: "L" },
];
const live = (o = {}) => ({
  id: G, title: "Mug", handle: "mug", descriptionHtml: "", vendor: "", productType: "", tags: [], status: "ACTIVE", seo: {}, options: [],
  variants: conn([{ id: "gid://shopify/ProductVariant/1", title: "Default Title", sku: "M", price: "10.00", selectedOptions: [], metafields: conn([]), inventoryItem: {} }]),
  media: conn([]), metafields: conn(MF), collections: conn([]), resourcePublications: conn([]), ...o,
});
const snapOf = (o) => core.normalizeProduct({ ...live(o), variants: live().variants.nodes.map((v) => ({ ...v, metafields: [] })), media: [], metafields: MF }, { collections: [] });

async function setup({ set, now = live({ title: "Typed today" }), others = {} } = {}) {
  await backupStore().put("v1", core.packJson(snapOf({ title: "Saved" })));
  const old = new Date(Date.now() - 864e5);
  const db = memoryDb({
    subscription: { rows: [{ id: "s", shop: SHOP, plan: "pro", status: "active" }] },
    backupRestore: { defaults: () => ({ status: "running", done: 0, restored: 0, failed: 0, skipped: 0, logJson: "[]" }) },
    backupProduct: { rows: [{ id: "b", shop: SHOP, productGid: G, title: "Saved", handle: "mug", latestHash: "h1", versionCount: 1, deletedAt: null }] },
    productVersion: { defaults: () => ({ capturedAt: new Date() }), rows: [{ id: "v", shop: SHOP, productGid: G, hash: "h1", r2Key: "v1", capturedAt: old }] },
    backupImage: {}, backupRun: {}, productLink: { rows: [{ id: "l", shop: SHOP, targetGid: G }, { id: "l2", shop: SHOP, targetGid: "other" }] },
  });
  const sets = [];
  const admin = client({
    BackupShop: { publications: conn([]), shop: {} }, BackupLocations: { locations: conn([]) }, BackupCollections: { collections: conn([]) },
    BackupLiveProduct: ({ id }) => ({ product: id === G ? now : others[id] || null }),
    BackupRestoreSet: (v) => { sets.push(v); return set?.(v, sets.length) || { productSet: { product: { id: v.identifier?.id || G }, userErrors: [] } }; },
    ...(others.byHandle ? { BackupByHandle: { productByIdentifier: { id: others.byHandle } } } : {}),
  });
  const real = admin.graphql;
  admin.graphql = (q, o) => (/productByIdentifier/.test(q) && others.byHandle
    ? Promise.resolve({ json: async () => ({ data: { productByIdentifier: { id: others.byHandle } } }) }) : real.call(admin, q, o));
  stub.db = db;
  stub.admin = async () => ({ admin });
  const restore = async (opts, items = [{ productGid: G, versionId: "v" }]) => {
    const r = await SB.startRestore(SHOP, items, opts);
    for (const end = Date.now() + 15000; db.tables.backupRestore.at(-1)?.status === "running" && Date.now() < end; ) await new Promise((f) => setTimeout(f, 0));
    const job = db.tables.backupRestore.at(-1);
    return { r, job, log: JSON.parse(job?.logJson || "[]") };
  };
  return { db, sets, restore };
}
const readVersion = async (v) => core.unpackJson(await backupStore().get(v.r2Key));

test("what the product has now is saved as a version before it is overwritten, and can be restored", async () => {
  const w = await setup();
  const { job } = await w.restore();
  assert.equal(job.status, "completed");
  const kept = w.db.tables.productVersion.filter((v) => v.id !== "v");
  // then what was put back goes on top: it is what the product has now
  assert.deepEqual(await Promise.all(kept.map(async (v) => (await readVersion(v)).title)), ["Typed today", "Saved"]);
  assert.equal(w.db.tables.backupProduct[0].latestHash, kept[1].hash);
  // no noted pair may overwrite what was just put back
  assert.deepEqual(w.db.tables.productLink.map((l) => l.id), ["l2"]);
  await w.restore({}, [{ productGid: G, versionId: kept[0].id }]);
  assert.equal(w.sets.at(-1).input.title, "Typed today");
});

test("the same state isn't saved twice, and 'newest version' means the newest from before the restore", async () => {
  const w = await setup();
  await w.restore({}, [{ productGid: G }]);
  assert.equal(w.sets[0].input.title, "Saved");
  await w.restore();
  const hashes = w.db.tables.productVersion.map((v) => v.hash);
  assert.ok(hashes.every((h, i) => h !== hashes[i - 1]));
});

test("what it has now can't be saved: nothing is overwritten", async () => {
  const w = await setup();
  w.db.productVersion.create = async () => { throw new Error("db timeout"); };
  const { job, log } = await w.restore();
  assert.equal(w.sets.length, 0);
  assert.equal(job.status, "failed");
  assert.match(log[0].m, /nothing was changed/i);
});

test("another product is overwritten (it has the URL): its state is kept, even if it was never backed up", async () => {
  const B = "gid://shopify/Product/2";
  const w = await setup({ now: null, others: { byHandle: B, [B]: live({ id: B, title: "Other mug" }) } });
  const { job } = await w.restore({ onHandleTaken: "overwrite" });
  assert.equal(job.status, "completed");
  const row = w.db.tables.backupProduct.find((r) => r.productGid.startsWith("replaced:"));
  assert.equal(row?.title, "Other mug");
  const v = w.db.tables.productVersion.find((x) => x.productGid === row.productGid);
  assert.equal((await readVersion(v)).title, "Other mug");
});

test("one network error: the same full restore is sent again, metafields included", async () => {
  const w = await setup({ set: (_, n) => { if (n === 1) throw new Error("fetch failed"); } });
  const { job, log } = await w.restore();
  assert.equal(job.status, "completed");
  assert.equal(log[0].m, "");
  assert.equal(w.sets.at(-1).input.metafields.length, 2);
});

test("Shopify stays down: the item fails, nothing is left out quietly", async () => {
  const w = await setup({ set: () => { throw new Error("GraphQL throttled: rate limit not recovering."); } });
  const { job } = await w.restore();
  assert.equal(job.status, "failed");
  assert.ok(w.sets.every((s) => s.input.metafields.length === 2));
});

test("one refused metafield: only that one is left out, and the run says so", async () => {
  const w = await setup({
    set: (v) => {
      const i = v.input.metafields.findIndex((m) => m.key === "size");
      if (i >= 0) return { productSet: { product: null, userErrors: [{ field: ["input", "metafields", String(i), "value"], message: "is invalid" }] } };
    },
  });
  const { job, log } = await w.restore();
  assert.deepEqual(w.sets.at(-1).input.metafields.map((m) => m.key), ["care"]);
  assert.equal(job.status, "partial");
  assert.match(log[0].m, /custom\.size/);
});

test("an error about collections doesn't cost the metafields", async () => {
  const w = await setup({
    set: (v) => v.input.collections && { productSet: { product: null, userErrors: [{ field: ["input", "collections"], message: "Collection not found" }] } },
  });
  const { job } = await w.restore();
  assert.equal(w.sets.at(-1).input.metafields.length, 2);
  assert.equal(job.status, "partial");
});

test("while one product takes long, the restore keeps saying it is alive, so no other server starts it again", async () => {
  const beats = [];
  const real = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { beats.push({ fn, ms }); return real(() => {}, 1e9); };
  try {
    let w;
    let seen;
    w = await setup({ set: () => {
      const job = w.db.tables.backupRestore.at(-1);
      job.heartbeatAt = new Date(0);
      beats[0]?.fn();
      seen = job.heartbeatAt;
      return null;
    } });
    await w.restore();
    assert.ok(beats[0]?.ms <= 2 * 60000);
    assert.ok(Date.now() - seen < 60000);
  } finally {
    globalThis.setInterval = real;
  }
});
