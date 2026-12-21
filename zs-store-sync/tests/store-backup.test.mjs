import test from "node:test";
import assert from "node:assert/strict";
import {
  BACKUP_PLANS,
  backupPlan,
  nextBackupAt,
  createProductAssembler,
  createCollectionIndex,
  createStockIndex,
  normalizeProduct,
  snapshotHash,
  diffSnapshots,
  changedFields,
  productSetInput,
  shouldAlert,
  purgeAfterFor,
  packJson,
  unpackJson,
  cleanFileName,
  versionKey,
  imageKey,
  PURGE_GRACE_DAYS,
  createBarcodeIndex,
  barcodesOf,
  sheetsFor,
  tombstoneKey,
  isProductGid,
} from "../app/lib/store-backup-core.js";

const P = "gid://shopify/Product/1";
const V1 = "gid://shopify/ProductVariant/11";
const V2 = "gid://shopify/ProductVariant/12";
const M1 = "gid://shopify/MediaImage/21";

function rawProduct(over = {}) {
  return {
    id: P,
    handle: "oak-frame",
    title: "Oak Frame",
    descriptionHtml: "<p>Solid oak</p>",
    vendor: "Profile",
    productType: "Frame",
    tags: ["oak", "frame"],
    status: "ACTIVE",
    seo: { title: null, description: null },
    options: [{ name: "Size", position: 1, values: ["A4", "A3"] }],
    pub0: true,
    pub1: false,
    variants: [
      { id: V2, title: "A3", position: 2, sku: "OAK-A3", barcode: "", price: "54.95", compareAtPrice: null, selectedOptions: [{ name: "Size", value: "A3" }], inventoryItem: { tracked: true }, metafields: [] },
      { id: V1, title: "A4", position: 1, sku: "OAK-A4", barcode: "9300000000017", price: "39.95", compareAtPrice: "44.95", selectedOptions: [{ name: "Size", value: "A4" }], image: { url: "https://cdn.shopify.com/s/files/1/oak.jpg?v=1" }, inventoryItem: { tracked: true, unitCost: { amount: "12.0" } }, metafields: [] },
    ],
    media: [{ id: M1, mediaContentType: "IMAGE", alt: "Oak", image: { url: "https://cdn.shopify.com/s/files/1/oak.jpg?v=123" } }],
    metafields: [{ namespace: "custom", key: "wood", type: "single_line_text_field", value: "oak" }, { namespace: "app--99--x", key: "y", type: "single_line_text_field", value: "z" }],
    ...over,
  };
}
const PUBS = ["gid://shopify/Publication/1", "gid://shopify/Publication/2"];

test("plans follow Masud's rules", () => {
  assert.deepEqual(BACKUP_PLANS.starter, { frequency: "daily", maxProducts: 500 });
  assert.deepEqual(BACKUP_PLANS.growth, { frequency: "daily", maxProducts: 5000 });
  assert.equal(BACKUP_PLANS.pro.frequency, "every6h");
  assert.equal(backupPlan("free"), null);
  assert.equal(PURGE_GRACE_DAYS, 7);
});

test("next backup: daily once a day, pro every 6 hours, always in the future", () => {
  const from = new Date("2026-12-21T10:00:00Z");
  const d = nextBackupAt("growth", "a.myshopify.com", from);
  assert.ok(d > from && d - from <= 24 * 3600e3);
  const p = nextBackupAt("pro", "a.myshopify.com", from);
  assert.ok(p > from && p - from <= 6 * 3600e3);
  assert.equal(nextBackupAt("free", "a.myshopify.com", from), null);
});

test("assembler groups bulk lines per product, variant metafields under variants", async () => {
  const out = [];
  const asm = createProductAssembler(async (p) => out.push(p));
  await asm.push({ id: P, handle: "a" });
  await asm.push({ id: V1, __parentId: P });
  await asm.push({ id: "gid://shopify/Metafield/5", namespace: "c", key: "k", __parentId: V1 });
  await asm.push({ id: M1, mediaContentType: "IMAGE", __parentId: P });
  await asm.push({ id: "gid://shopify/Product/2", handle: "b" });
  await asm.push({ id: "gid://shopify/ProductVariant/99", __parentId: "gid://shopify/Product/404" });
  const r = await asm.end();
  assert.equal(out.length, 2);
  assert.equal(out[0].variants[0].metafields.length, 1);
  assert.equal(out[0].media.length, 1);
  assert.deepEqual(r, { count: 2, orphans: 1 });
});

test("collection and stock indexes", () => {
  const c = createCollectionIndex();
  c.push({ id: "gid://shopify/Collection/7", handle: "frames", title: "Frames" });
  c.push({ id: P, __parentId: "gid://shopify/Collection/7" });
  assert.equal(c.byProduct.get(P)[0].handle, "frames");
  const s = createStockIndex();
  s.push({ id: "gid://shopify/InventoryItem/1", tracked: true, variant: { id: V1, product: { id: P } } });
  s.push({ __parentId: "gid://shopify/InventoryItem/1", location: { id: "gid://shopify/Location/1" }, quantities: [{ name: "available", quantity: 4 }] });
  assert.equal(s.sheet[P][V1]["gid://shopify/Location/1"], 4);
});

test("snapshot: variants in position order, CDN query dropped, channels kept", () => {
  const snap = normalizeProduct(rawProduct(), { pubIds: PUBS });
  assert.deepEqual(snap.variants.map((v) => v.sku), ["OAK-A4", "OAK-A3"]);
  assert.equal(snap.media[0].src, "https://cdn.shopify.com/s/files/1/oak.jpg");
  assert.deepEqual(snap.publications, [PUBS[0]]);
});

test("hash ignores where the image copy lives and the CDN version", () => {
  const a = normalizeProduct(rawProduct(), { pubIds: PUBS });
  const b = normalizeProduct(rawProduct({ media: [{ id: M1, mediaContentType: "IMAGE", alt: "Oak", image: { url: "https://cdn.shopify.com/s/files/1/oak.jpg?v=999" } }] }), { pubIds: PUBS });
  b.media[0].key = "shops/x/img/abc/oak.jpg";
  assert.equal(snapshotHash(a), snapshotHash(b));
  const c = normalizeProduct(rawProduct({ title: "Oak Frame Deluxe" }), { pubIds: PUBS });
  assert.notEqual(snapshotHash(a), snapshotHash(c));
});

test("diff lists price and title changes; changedFields for the version list", () => {
  const a = normalizeProduct(rawProduct());
  const raw = rawProduct({ title: "Oak Frame Deluxe" });
  raw.variants[1].price = "29.95";
  const b = normalizeProduct(raw);
  const rows = diffSnapshots(a, b);
  assert.ok(rows.find((r) => r.field === "Title" && r.after === "Oak Frame Deluxe"));
  assert.ok(rows.find((r) => r.field === "A4: Price" && r.before === "39.95" && r.after === "29.95"));
  assert.deepEqual(changedFields(a, b).sort(), ["Price", "Title"]);
  assert.deepEqual(changedFields(null, b), ["First backup"]);
});

test("restore input for a deleted product: images from R2, stock, barcodes, no app metafields", () => {
  const snap = normalizeProduct(rawProduct(), { pubIds: PUBS, collections: [{ id: "gid://shopify/Collection/7", handle: "f", title: "F" }, { id: "gid://shopify/Collection/8", handle: "g", title: "G" }] });
  snap.media[0].key = "k";
  const { input, notes } = productSetInput(snap, {
    imageUrl: () => "https://r2.example/signed",
    collections: new Set(["gid://shopify/Collection/7"]),
    locations: new Set(["gid://shopify/Location/1"]),
    stock: { [V1]: { "gid://shopify/Location/1": 4, "gid://shopify/Location/9": 2 } },
  });
  assert.equal(input.id, undefined);
  assert.equal(input.handle, "oak-frame");
  assert.equal(input.files[0].originalSource, "https://r2.example/signed");
  assert.equal(input.files[0].filename, "oak.jpg");
  assert.equal(input.variants[0].file, input.files[0]);
  assert.deepEqual(input.variants[0].barcodes, [{ value: "9300000000017" }]);
  assert.equal(input.variants[0].barcode, undefined);
  assert.equal(input.variants[0].id, undefined);
  assert.deepEqual(input.variants[0].inventoryQuantities, [{ locationId: "gid://shopify/Location/1", name: "available", quantity: 4 }]);
  assert.deepEqual(input.metafields.map((m) => m.namespace), ["custom"]);
  assert.deepEqual(input.collections, ["gid://shopify/Collection/7"]);
  assert.ok(notes.some((n) => /collection/.test(n)) && notes.some((n) => /location/.test(n)));
});

test("restore input for a live product keeps its variant and media ids, never sets stock", () => {
  const snap = normalizeProduct(rawProduct());
  const { input } = productSetInput(snap, {
    existing: { variantIds: new Set([V1, V2]), mediaIds: new Set([M1]) },
    stock: { [V1]: { "gid://shopify/Location/1": 4 } },
  });
  assert.deepEqual(input.variants.map((v) => v.id), [V1, V2]);
  assert.deepEqual(input.files[0], { id: M1, alt: "Oak" });
  assert.equal(input.variants[0].inventoryQuantities, undefined);
});

test("mass-delete alert: over the threshold, once per cooldown", () => {
  const now = new Date("2026-12-21T10:00:00Z");
  assert.equal(shouldAlert({ recentDeletes: 20, lastAlertAt: null, now }), false);
  assert.equal(shouldAlert({ recentDeletes: 21, lastAlertAt: null, now }), true);
  assert.equal(shouldAlert({ recentDeletes: 50, lastAlertAt: new Date(now - 3600e3), now }), false);
  assert.equal(shouldAlert({ recentDeletes: 50, lastAlertAt: new Date(now - 7 * 3600e3), now }), true);
});

test("plan drop: purge 7 days later, once; a paid plan clears it", () => {
  const now = new Date("2026-12-21T10:00:00Z");
  const r = purgeAfterFor("free", null, now);
  assert.equal(r.purgeAfter.toISOString(), "2026-12-28T10:00:00.000Z");
  assert.deepEqual(purgeAfterFor("free", r.purgeAfter, now), { purgeAfter: undefined });
  assert.deepEqual(purgeAfterFor("growth", r.purgeAfter, now), { purgeAfter: null });
});

test("packing, file names and keys", () => {
  assert.deepEqual(unpackJson(packJson({ a: [1, "ü"] })), { a: [1, "ü"] });
  assert.equal(cleanFileName("oak_1b2c3d4e-1111-2222-3333-444455556666.jpg"), "oak.jpg");
  assert.equal(versionKey("Shop.myshopify.com", P, "ab".repeat(32)), `shops/shop.myshopify.com/v/1/${"ab".repeat(12)}.json.gz`);
  assert.match(imageKey("s", "f".repeat(64), "a b?.jpg"), /^shops\/s\/img\/f{32}\/a-b-.jpg$/);
});

test("diff shows a changed variant metafield under the variant's name", () => {
  const base = { title: "T", handle: "t", variants: [{ title: "Small", sku: "A", price: "1.00", selectedOptions: [{ name: "Size", value: "Small" }], metafields: [{ namespace: "ztv", key: "k1", value: "a" }] }] };
  const changed = JSON.parse(JSON.stringify(base));
  changed.variants[0].metafields[0].value = "b";
  const rows = diffSnapshots(base, changed);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].field, "Small: Metafields");
  assert.match(rows[0].after, /ztv\.k1/);
  assert.deepEqual(changedFields(base, changed), ["Metafields"]);
});

test("diff of 300 identical variants is empty, and a late variant's price shows", () => {
  const mk = (n, price) => ({ title: `V${n}`, sku: `S${n}`, price, selectedOptions: [{ name: "N", value: String(n) }], metafields: [] });
  const a = { title: "T", handle: "t", variants: Array.from({ length: 300 }, (_, i) => mk(i + 1, "1.00")) };
  const b = JSON.parse(JSON.stringify(a));
  assert.deepEqual(diffSnapshots(a, b), []);
  b.variants[279].price = "9.99";
  const rows = diffSnapshots(a, b);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].field, "V280: Price");
});

test("barcodes: the separate read keeps only lists `barcode` can't hold", () => {
  const b = createBarcodeIndex();
  b.push({ id: V1 });
  b.push({ value: "111", type: null, __parentId: V1 });
  b.push({ value: "222", type: "EAN", __parentId: V1 });
  b.push({ id: V2 });
  b.push({ value: "333", type: null, __parentId: V2 });
  b.push({ value: "x", __parentId: "gid://shopify/ProductVariant/404" });
  assert.deepEqual(b.end(), { orphans: 1 });
  assert.deepEqual(b.byVariant.get(V1), [{ value: "111", type: null }, { value: "222", type: "EAN" }]);
  assert.equal(b.byVariant.has(V2), false);
});

test("barcodes: snapshot keeps the full list, plain products hash as before", () => {
  const plain = normalizeProduct(rawProduct());
  assert.equal(plain.variants[0].barcodes, undefined);
  const before = snapshotHash(plain);
  const raw = rawProduct();
  raw.variants[1].barcodes = [{ value: "9300000000017", type: null }]; // one plain barcode: same as `barcode`
  assert.equal(snapshotHash(normalizeProduct(raw)), before);
  raw.variants[1].barcodes = [{ value: "9300000000017", type: null }, { value: "0123456789012", type: "UPC" }];
  const rich = normalizeProduct(raw);
  assert.equal(rich.variants[0].barcode, "9300000000017");
  assert.deepEqual(rich.variants[0].barcodes.map((x) => x.value), ["9300000000017", "0123456789012"]);
  assert.notEqual(snapshotHash(rich), before);
  // a live read: connection shape, no deprecated `barcode`
  const live = rawProduct();
  delete live.variants[1].barcode;
  live.variants[1].barcodes = { nodes: [{ value: "9300000000017", type: null }] };
  assert.equal(normalizeProduct(live).variants[0].barcode, "9300000000017");
  assert.deepEqual(barcodesOf({ barcode: "5" }), [{ value: "5", type: null }]);
  assert.deepEqual(barcodesOf({}), []);
});

test("barcodes: restore sends the whole list (old snapshots: the one barcode); live variants get [] to clear", () => {
  const snap = normalizeProduct(rawProduct());
  snap.variants[0].barcodes = [{ value: "1", type: "EAN" }, { value: "2", type: null }];
  const { input } = productSetInput(snap);
  assert.deepEqual(input.variants[0].barcodes, [{ value: "1", type: "EAN" }, { value: "2" }]);
  assert.equal(input.variants[1].barcodes, undefined); // new variant, no barcode: nothing sent
  const old = normalizeProduct(rawProduct());
  const live = productSetInput(old, { existing: { variantIds: new Set([V1, V2]), mediaIds: new Set() } }).input;
  assert.deepEqual(live.variants[0].barcodes, [{ value: "9300000000017" }]);
  assert.deepEqual(live.variants[1].barcodes, []);
  const rows = diffSnapshots(old, snap);
  assert.ok(rows.find((r) => r.field === "A4: Barcode" && r.after === "1, 2"));
});

test("stock sheet choice: strictly before a deletion, up to the last sighting otherwise", () => {
  const at = (h) => new Date(`2026-12-21T${String(h).padStart(2, "0")}:00:00Z`);
  const sheets = [{ id: "r3", startedAt: at(12) }, { id: "r2", startedAt: at(6) }, { id: "r1", startedAt: at(0) }];
  // found deleted by run r2's own check: r2's sheet (read after the check) lacks it
  assert.deepEqual(sheetsFor(sheets, { deletedAt: at(6) }).map((r) => r.id), ["r1"]);
  // deleted by webhook during r2
  assert.deepEqual(sheetsFor(sheets, { deletedAt: at(7) }).map((r) => r.id), ["r2", "r1"]);
  // not known as deleted: last seen by r2 (lastSeenAt = r2's start) → r2's sheet has it
  assert.deepEqual(sheetsFor(sheets, { deletedAt: null, lastSeenAt: at(6) }).map((r) => r.id), ["r2", "r1"]);
  assert.equal(sheetsFor(sheets, null).length, 3);
});

test("a product replaced by a restore keeps its history under a key that is no product id", () => {
  const k = tombstoneKey("gid://shopify/Product/42", 1700000000000);
  assert.equal(k, "replaced:gid://shopify/Product/42:1700000000000");
  assert.equal(isProductGid(k), false);
  assert.equal(isProductGid("gid://shopify/Product/42"), true);
  assert.equal(isProductGid(""), false);
});
