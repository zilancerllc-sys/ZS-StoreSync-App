// The product backup and restore from end to end, against a store that holds
// real state: what comes back is compared with what was there, field by field.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";
import { backupShop, fullProduct, visible, CDN } from "./helpers/backup-shop.mjs";

const dir = fs.mkdtempSync(path.join(tmpdir(), "zs-run-"));
process.env.BACKUP_STORE_DIR = dir;
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const SB = await load("store-backup.server.js");
const SHOP = "own.myshopify.com";

function setup(products = [1, 2, 3].map((n) => fullProduct(n))) {
  const w = backupShop(products);
  w.db = stub.db = memoryDb({
    subscription: { rows: [{ id: "s", shop: SHOP, plan: "pro", status: "active" }] },
    storeBackup: { rows: [{ id: "sb", shop: SHOP, enabled: true, purgeAfter: null, nextRunAt: new Date(Date.now() + 864e5), lastOkAt: null }] },
    backupRestore: { defaults: () => ({ status: "running", done: 0, restored: 0, failed: 0, skipped: 0, logJson: "[]" }) },
    backupRun: { defaults: () => ({ status: "running", startedAt: new Date(), stockKey: null }) },
    backupProduct: { unique: [["shop", "productGid"]], defaults: () => ({ deletedAt: null, restoredAt: null, restoredAs: null, versionCount: 1 }) },
    productVersion: { defaults: () => ({ capturedAt: new Date() }) },
    backupImage: {}, productLink: {}, productDeletion: {},
  });
  stub.admin = async () => ({ admin: w });
  globalThis.fetch = w.fetch;
  w.backup = async () => { await tick(); return SB.runBackup(SHOP); };
  w.settle = async () => { for (const end = Date.now() + 15000; w.db.tables.backupRestore.at(-1)?.status === "running" && Date.now() < end; ) await tick(); return w.db.tables.backupRestore.at(-1); };
  w.restore = async (items, opts) => { await tick(); const r = await SB.startRestore(SHOP, items, opts); assert.ok(r.id, r.error); const job = await w.settle(); return { job, log: JSON.parse(job.logJson) }; };
  w.deleted = () => w.db.tables.backupProduct.filter((p) => p.deletedAt && !p.restoredAt).map((p) => p.productGid);
  return w;
}
// separate runs get separate times
const tick = () => new Promise((r) => setImmediate(() => setImmediate(r)));
const state = (w) => w.products.map(visible).sort((a, b) => a.handle.localeCompare(b.handle));

test("deleted products come back exactly as they were: one, many, all", async () => {
  const w = setup();
  const before = state(w);
  assert.equal((await w.backup()).status, "ok");
  const all = w.products.splice(0);
  await w.backup();
  assert.equal(w.deleted().length, 3);
  await w.restore([{ productGid: all[1].id }]);
  assert.deepEqual(visible(w.products[0]), before[1]);
  const { job } = await w.restore(w.deleted().map((productGid) => ({ productGid })));
  assert.equal(job.status, "completed");
  assert.deepEqual(state(w), before);
  assert.deepEqual(w.deleted(), []);
  // nothing new to save afterwards but the three re-created products
  assert.equal((await w.backup()).status, "ok");
  assert.equal(w.db.tables.backupProduct.length, 3);
});

test("an older version put back over a changed product: every field the preview shows is back, stock is left alone", async () => {
  const p = fullProduct(1, { category: null });
  Object.assign(p.variants[0].inventoryItem, { countryCodeOfOrigin: null, harmonizedSystemCode: null, unitCost: null });
  p.variants[1].metafields = [];
  const w = setup([p]);
  const before = state(w);
  await w.backup();
  const v = w.db.tables.productVersion[0].id;
  const now = w.products[0];
  Object.assign(now, { title: "New", descriptionHtml: "x", vendor: "v", tags: [], status: "DRAFT", templateSuffix: null, category: { id: "gid://shopify/TaxonomyCategory/zz" }, collections: [], metafields: [], seo: { title: null, description: null } });
  for (const x of now.variants) {
    Object.assign(x, { price: "1.00", sku: "new", compareAtPrice: null, barcodes: [], barcode: null, metafields: [{ namespace: "custom", key: "late", type: "single_line_text_field", value: "x" }] });
    x.inventoryItem = { tracked: true, requiresShipping: false, countryCodeOfOrigin: "US", harmonizedSystemCode: "111111", unitCost: { amount: "9.00" }, measurement: { weight: { value: 7, unit: "GRAMS" } } };
  }
  now.media.pop();
  const shown = (await SB.restorePreview(SHOP, v)).rows.map((r) => r.field);
  for (const f of ["Category", "S: Cost", "S: Country of origin", "S: HS code", "S: Weight", "M: Cost"]) assert.ok(shown.includes(f), f);
  const { job } = await w.restore([{ productGid: now.id, versionId: v }]);
  assert.equal(job.status, "completed");
  assert.deepEqual(state(w), before);
  assert.deepEqual((await SB.restorePreview(SHOP, v)).rows, []);
});

test("Shopify won't clear a value: the rest is restored and the result says so", async () => {
  const w = setup([fullProduct(1, { category: null })]);
  await w.backup();
  w.products[0].category = { id: "gid://shopify/TaxonomyCategory/zz" };
  w.products[0].title = "New";
  w.hooks.BackupRestoreSet = ({ input }) => (input.category === null ? { productSet: { product: null, userErrors: [{ field: ["input", "category"], message: "Category is invalid" }] } } : null);
  const { job, log } = await w.restore([{ productGid: w.products[0].id, versionId: w.db.tables.productVersion[0].id }]);
  assert.equal(w.products[0].title, "Item 1");
  assert.equal(job.status, "partial");
  assert.match(log[0].m, /category.*still there/);
});

test("the preview promises no sales channel it won't switch off", async () => {
  const w = setup([fullProduct(1)]);
  await w.backup();
  w.products[0].publications.push("gid://shopify/Publication/2");
  assert.deepEqual((await SB.restorePreview(SHOP, w.db.tables.productVersion[0].id)).rows, []);
  w.products[0].publications = [];
  assert.deepEqual((await SB.restorePreview(SHOP, w.db.tables.productVersion[0].id)).rows.map((r) => r.field), ["Sales channels"]);
});

// ── bulk reads that go wrong ────────────────────────────────────────────────
const bad = {
  "the product list comes back empty": (k) => k === "products" && { lines: [], objectCount: "0" },
  "only some products come back": (k, all) => k === "products" && { lines: all.slice(0, all.length / 3), objectCount: String(all.length / 3), fileSize: undefined },
  "the file is cut off after a whole line": (k, all) => k === "products" && { lines: all.slice(0, -3) },
  "the file is cut off in the middle of a line": (k, all) => k === "products" && { text: all.map((x) => JSON.stringify(x)).join("\n").slice(0, -40) },
  "Shopify counts lines but gives no file": (k) => k === "products" && { url: null },
  "the operation fails": (k) => k === "products" && { status: "FAILED", errorCode: "INTERNAL_SERVER_ERROR" },
  "the operation expires": (k) => k === "products" && { status: "EXPIRED" },
  "the operation is cancelled": (k) => k === "collections" && { status: "CANCELED" },
  "the collection list comes back empty": (k) => k === "collections" && { lines: [], objectCount: "0" },
  "the barcode list comes back empty": (k) => k === "barcodes" && { lines: [], objectCount: "0" },
};
for (const [name, bulk] of Object.entries(bad)) {
  test(`${name}: failed, nothing marked deleted, the newest versions stay good, and it is tried again`, async () => {
    const w = setup();
    await w.backup();
    const good = w.db.tables.productVersion.length;
    w.bulk = bulk;
    const r = await w.backup();
    assert.equal(r.status, "failed", r.summary);
    assert.deepEqual(w.deleted(), []);
    assert.equal(w.db.tables.productVersion.length, good);
    assert.ok(w.db.tables.storeBackup[0].nextRunAt - Date.now() < 3700e3);
    assert.doesNotMatch(w.db.tables.storeBackup[0].lastError, /undefined|\[object/);
    // and the next good one is ok, with one real deletion found
    w.bulk = null;
    w.products.shift();
    assert.equal((await w.backup()).status, "ok");
    assert.equal(w.deleted().length, 1);
  });
}
test("a store that really has no products left: its products are listed as deleted", async () => {
  const w = setup();
  await w.backup();
  w.products.length = 0;
  assert.equal((await w.backup()).status, "ok");
  assert.equal(w.deleted().length, 3);
});
test("the first backup of a store reads nothing: failed, not an empty good backup", async () => {
  const w = setup();
  w.bulk = (k) => ({ lines: [], objectCount: "0", k });
  assert.equal((await w.backup()).status, "failed");
  assert.equal(w.db.tables.storeBackup[0].lastOkAt, null);
});
test("a second failure in a row keeps the usual time (no endless tries)", async () => {
  const w = setup();
  w.bulk = (k) => k === "products" && { status: "FAILED" };
  await w.backup();
  const usual = new Date(Date.now() + 20 * 3600e3);
  w.db.tables.storeBackup[0].nextRunAt = usual;
  await w.backup();
  assert.equal(w.db.tables.storeBackup[0].nextRunAt, usual);
});
test("disk full: nothing changes and the reason is readable", async () => {
  const w = setup();
  const real = fs.createWriteStream;
  fs.createWriteStream = () => { const s = real(path.join(dir, "x")); s._write = (_c, _e, cb) => cb(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })); s._writev = null; return s; };
  try {
    const r = await w.backup();
    assert.equal(r.status, "failed");
    assert.match(r.summary, /no room/);
    assert.equal(fs.readdirSync(tmpdir()).filter((f) => f.startsWith("zs-bulk-")).length, 0);
  } finally {
    fs.createWriteStream = real;
  }
});

// ── a server that stops ─────────────────────────────────────────────────────
// The restore is frozen for good at one call, as by a kill; its row goes quiet
// and the next server takes it over.
const STOPS = {
  "before the product is created": "BackupRestoreSet",
  "after the product was created, before it was noted": "after:BackupRestoreSet",
  "after its channels were set, before it was noted": "after:BackupRestorePublish",
  "while the product is looked up": "BackupByHandle",
};
for (const [name, at] of Object.entries(STOPS)) {
  test(`restore stopped ${name}: the next server finishes it, once`, async () => {
    const w = setup();
    const before = state(w);
    await w.backup();
    const gids = w.products.splice(0).map((p) => p.id);
    await w.backup();
    let hit = 0;
    w.hooks[at] = () => (++hit === 2 ? new Promise(() => {}) : undefined);
    await tick();
    await SB.startRestore(SHOP, gids.map((productGid) => ({ productGid })));
    for (let i = 0; i < 400 && hit < 2; i++) await tick();
    assert.equal(hit, 2);
    await tick();
    w.hooks = {};
    w.db.tables.backupRestore[0].heartbeatAt = new Date(Date.now() - 11 * 60000);
    await SB.resumeRestores();
    const job = await w.settle();
    assert.equal(job.status, "completed", job.logJson);
    assert.equal(job.restored, 3);
    assert.deepEqual(state(w), before);
    assert.deepEqual(w.deleted(), []);
    assert.doesNotMatch(job.logJson, /making/);
  });
}
test("stopped for good after the product was moved in the index, before the count: still counted as restored", async () => {
  const w = setup([fullProduct(1)]);
  await w.backup();
  const [p] = w.products.splice(0);
  await w.backup();
  const real = w.db.backupRestore.update;
  let frozen = false;
  w.db.backupRestore.update = (a) => (a.data.done === 1 ? ((frozen = true), new Promise(() => {})) : real(a));
  await SB.startRestore(SHOP, [{ productGid: p.id }]);
  for (let i = 0; i < 400 && !frozen; i++) await tick();
  w.db.backupRestore.update = real;
  w.db.tables.backupRestore[0].heartbeatAt = new Date(Date.now() - 11 * 60000);
  await SB.resumeRestores();
  const job = await w.settle();
  assert.equal(job.status, "completed", job.logJson);
  assert.equal(w.products.length, 1);
});
test("somebody else's product with the same URL is never taken for ours", async () => {
  const w = setup([fullProduct(1)]);
  await w.backup();
  w.products.splice(0);
  await w.backup();
  w.products.push(fullProduct(9, { handle: "item-1", title: "Something else", createdAt: new Date().toISOString() }));
  w.db.tables.backupRestore.push({ id: "r", shop: SHOP, status: "running", itemsJson: JSON.stringify([{ productGid: "gid://shopify/Product/1" }]), onHandleTaken: "skip", restoreStock: true, total: 1, done: 0, restored: 0, failed: 0, skipped: 0, createdAt: new Date(), heartbeatAt: new Date(0), logJson: JSON.stringify([{ t: "item-1", s: "running", m: "", making: { handle: "item-1", at: new Date(Date.now() - 60000).toISOString(), free: true } }]) });
  await SB.resumeRestores();
  const job = await w.settle();
  assert.equal(job.skipped, 1);
  assert.equal(w.products[0].title, "Something else");
});
test("stop: what is done stays, the rest is not touched", async () => {
  const w = setup();
  await w.backup();
  const gids = w.products.splice(0).map((p) => p.id);
  await w.backup();
  w.hooks["after:BackupRestoreSet"] = () => SB.cancelRestore(SHOP, w.db.tables.backupRestore.at(-1).id);
  const { job } = await w.restore(gids.map((productGid) => ({ productGid })));
  assert.equal(job.status, "stopped");
  assert.equal(w.products.length, 1);
  assert.equal(w.deleted().length, 2);
});
test("a backup whose server stopped is closed and made again soon", async () => {
  const w = setup();
  w.db.tables.backupRun.push({ id: "dead", shop: SHOP, status: "running", startedAt: new Date(Date.now() - 864e5), heartbeatAt: new Date(Date.now() - 4 * 60000), stockKey: null });
  await SB.backupOverview(SHOP).catch(() => {});
  assert.equal(w.db.tables.backupRun[0].status, "failed");
  assert.ok(w.db.tables.storeBackup[0].nextRunAt <= new Date());
});

// ── images ──────────────────────────────────────────────────────────────────
test("large images: one in memory at a time, and one over 25 MB is not read to its end", async () => {
  const w = setup([1, 2, 3, 4, 5].map((n) => fullProduct(n)));
  const small = w.fetch;
  let held = 0;
  let most = 0;
  let served = 0;
  globalThis.fetch = async (u) => {
    if (!String(u).startsWith(CDN)) return small(u);
    const over = String(u).includes("p5-a");
    let n = 0;
    return new Response(new ReadableStream({
      pull(c) {
        if (!n++) most = Math.max(most, ++held);
        if (over) served++;
        if (n > (over ? 100 : 6)) { held--; return c.close(); }
        c.enqueue(new Uint8Array(1024 * 1024).fill(Number(String(u).match(/p(\d)/)[1])));
      },
      cancel() { if (n) held--; },
    }, { highWaterMark: 0 }), { headers: { "content-type": "image/jpeg" } });
  };
  const r = await w.backup();
  assert.equal(r.status, "ok");
  assert.equal(most, 1);
  assert.ok(served < 30, String(served));
  assert.match(w.db.tables.backupRun[0].error, /p5-a.jpg not copied \(image over 25 MB\)/);
});

test("a product deleted right after an older version was put back comes back as that version", async () => {
  const w = setup([fullProduct(1)]);
  const before = state(w);
  await w.backup();
  const old = w.db.tables.productVersion[0].id;
  w.products[0].title = "Changed";
  await w.backup();
  await w.restore([{ productGid: w.products[0].id, versionId: old }]);
  assert.deepEqual(state(w), before);
  w.products.splice(0);
  await w.backup();
  await w.restore(w.deleted().map((productGid) => ({ productGid })));
  assert.deepEqual(state(w), before);
});
