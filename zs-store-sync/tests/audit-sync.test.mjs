import test from "node:test";
import assert from "node:assert/strict";
import { instantSyncRequeueRows, MAX_RECENT_FAILURES } from "../app/lib/instant-sync-requeue.js";
import { productRestoreInputs, collectionRestoreInput } from "../app/lib/backup-core.js";

const job = {
  instantSync: true,
  mode: "sync",
  scheduleId: null,
  shop: "owner.myshopify.com",
  sourceShop: "source.myshopify.com",
  productFilter: { ids: ["11", "22", "11"] },
};

test("a failed instant-sync run puts its product ids back, once each", () => {
  assert.deepEqual(instantSyncRequeueRows(job, 1), [
    { ownerShop: "owner.myshopify.com", sourceShop: "source.myshopify.com", productId: "11" },
    { ownerShop: "owner.myshopify.com", sourceShop: "source.myshopify.com", productId: "22" },
  ]);
});

test("only instant-sync runs are requeued", () => {
  assert.deepEqual(instantSyncRequeueRows({ ...job, instantSync: false }, 1), []);
  assert.deepEqual(instantSyncRequeueRows({ ...job, scheduleId: "s1" }, 1), []);
  assert.deepEqual(instantSyncRequeueRows({ ...job, mode: "migrate" }, 1), []);
  assert.deepEqual(instantSyncRequeueRows({ ...job, productFilter: null }, 1), []);
  assert.deepEqual(instantSyncRequeueRows({ ...job, productFilter: { ids: ["abc"] } }, 1), []);
});

test("a pairing that keeps failing stops being requeued", () => {
  assert.equal(instantSyncRequeueRows(job, MAX_RECENT_FAILURES).length, 2);
  assert.deepEqual(instantSyncRequeueRows(job, MAX_RECENT_FAILURES + 1), []);
});

const productSnap = (extra) => ({
  title: "T",
  handle: "t",
  status: "ACTIVE",
  tags: [],
  seo: {},
  variants: [],
  metafields: [],
  ...extra,
});

test("restore clears a category the sync added to a product that had none", () => {
  const { product } = productRestoreInputs("P1", productSnap({ category: null }), []);
  assert.equal("category" in product, true);
  assert.equal(product.category, null);
});

test("restore puts a kept category back, and leaves it alone for old snapshots", () => {
  assert.equal(productRestoreInputs("P1", productSnap({ category: "gid://shopify/TaxonomyCategory/aa" }), []).product.category, "gid://shopify/TaxonomyCategory/aa");
  assert.equal("category" in productRestoreInputs("P1", productSnap({}), []).product, false);
});

test("collection restore flags a collection that had no image", () => {
  const base = { title: "C", handle: "c", seo: {}, metafields: [] };
  assert.equal(collectionRestoreInput("C1", { ...base, image: null }).hadNoImage, true);
  assert.equal(collectionRestoreInput("C1", { ...base, image: { src: "https://x/a.jpg", altText: "" } }).hadNoImage, false);
  // older snapshot without the field: nothing known, nothing said
  assert.equal(collectionRestoreInput("C1", base).hadNoImage, false);
});
