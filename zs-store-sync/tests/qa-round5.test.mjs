import { test } from "node:test";
import assert from "node:assert/strict";
import { subscriptionRetryInputs, codesNeedChecking } from "../app/lib/discount-context.js";
import {
  isTimeoutTransferError,
  isTransientTransferError,
  diskReservations,
  diskHasRoom,
  TIMEOUTS_BEFORE_FAILURE,
} from "../app/lib/transfer-slots.js";
import { failureMemory } from "../app/lib/media-failures.js";
import { isCreatedForPairing } from "../app/lib/undo-gids.js";
import { collectionImageNeeded, sameImageFile, collectionWouldChange } from "../app/lib/backup-core.js";
import { mediaInputs } from "../app/lib/product-paging.js";

// ── M1: subscription settings retry never widens a discount ─────────────────
test("a subscription-only discount is skipped, never retried without its settings", () => {
  const r = subscriptionRetryInputs({
    title: "Subs only",
    recurringCycleLimit: 2,
    customerGets: { value: { percentage: 0.1 }, appliesOnSubscription: true, appliesOnOneTimePurchase: false },
  });
  assert.ok(r.skip);
  assert.equal(r.inputs, undefined);
  // free shipping keeps the booleans at the top level
  assert.ok(subscriptionRetryInputs({ appliesOnSubscription: true, appliesOnOneTimePurchase: false }).skip);
});

test("first retry drops only recurringCycleLimit; booleans only when they are the defaults", () => {
  const both = {
    title: "Both",
    recurringCycleLimit: 3,
    customerGets: { value: { percentage: 0.1 }, appliesOnSubscription: true, appliesOnOneTimePurchase: true },
  };
  const r = subscriptionRetryInputs(both);
  assert.equal(r.skip, undefined);
  // without the cycle limit first; last, one-time purchases only (round 6)
  assert.equal(r.inputs.length, 2);
  assert.deepEqual(r.inputs[0], {
    title: "Both",
    customerGets: { value: { percentage: 0.1 }, appliesOnSubscription: true, appliesOnOneTimePurchase: true },
  });
  assert.deepEqual(r.inputs[1], { title: "Both", customerGets: { value: { percentage: 0.1 } } });
  assert.equal(both.recurringCycleLimit, 3); // not changed in place

  const defaults = {
    title: "Default",
    recurringCycleLimit: 1,
    customerGets: { value: { percentage: 0.1 }, appliesOnSubscription: false, appliesOnOneTimePurchase: true },
  };
  const d = subscriptionRetryInputs(defaults);
  assert.equal(d.inputs.length, 2);
  assert.ok(!("recurringCycleLimit" in d.inputs[0]));
  assert.equal(d.inputs[0].customerGets.appliesOnSubscription, false);
  assert.deepEqual(d.inputs[1], { title: "Default", customerGets: { value: { percentage: 0.1 } } });

  // defaults and no cycle limit: one retry without the booleans
  const noCycle = subscriptionRetryInputs({ customerGets: { value: {}, appliesOnSubscription: false, appliesOnOneTimePurchase: true } });
  assert.equal(noCycle.inputs.length, 1);
  assert.deepEqual(noCycle.inputs[0], { customerGets: { value: {} } });

  // nothing subscription-related: nothing to retry
  assert.deepEqual(subscriptionRetryInputs({ title: "x", customerGets: { value: {} } }), { inputs: [], warnings: [] });
});

// ── L1: codes paged only when the copy may lack some ────────────────────────
test("codes are paged only when the copy holds fewer than the source's usable codes", () => {
  assert.equal(codesNeedChecking(480, 470), false); // codes used up on the source since
  assert.equal(codesNeedChecking(480, 480), false);
  assert.equal(codesNeedChecking(470, 480), true); // codes added on the source
  assert.equal(codesNeedChecking(null, 5), true);
  assert.equal(codesNeedChecking(undefined, 5), true);
});

// ── L3: timeouts count apart and stop a file after 3 ────────────────────────
test("timeouts are told apart from disk errors and stop a file after 3", () => {
  assert.equal(isTimeoutTransferError("The operation was aborted due to timeout"), true);
  assert.equal(isTimeoutTransferError("UND_ERR_HEADERS_TIMEOUT"), true);
  assert.equal(isTimeoutTransferError("not enough temporary disk space on our server right now — try again later"), false);
  assert.equal(isTimeoutTransferError("download failed (HTTP 404)"), false);
  assert.equal(isTransientTransferError("ETIMEDOUT"), true);

  let t = 0;
  const mem = failureMemory({ maxFailures: TIMEOUTS_BEFORE_FAILURE, now: () => t });
  const key = "a>b|gid://shopify/Video/1";
  mem.fail(key);
  mem.fail(key);
  assert.equal(mem.blocked(key), false);
  mem.fail(key);
  assert.equal(mem.blocked(key), true);
  t += 24 * 60 * 60 * 1000 + 1; // same 24 h as the failure memory
  assert.equal(mem.blocked(key), false);
});

// ── L7: created by THIS store pairing ───────────────────────────────────────
function fakeDb(items, jobs) {
  return {
    jobCreatedItem: {
      findMany: async ({ where }) => items.filter((i) => i.shop === where.shop && i.gid === where.gid),
    },
    migrationJob: {
      count: async ({ where }) =>
        jobs.filter((j) => where.id.in.includes(j.id) && j.shop === where.shop && j.sourceShop === where.sourceShop).length,
    },
  };
}

test("an item counts as ours only when a job of the same source store created it", async () => {
  const gid = "gid://shopify/DiscountCodeNode/1";
  const db = fakeDb([{ shop: "t", gid, jobId: "j1" }], [{ id: "j1", shop: "t", sourceShop: "a" }]);
  assert.equal(await isCreatedForPairing(db, { shop: "t", sourceShop: "a", gid }), true);
  assert.equal(await isCreatedForPairing(db, { shop: "t", sourceShop: "b", gid }), false);
  assert.equal(await isCreatedForPairing(db, { shop: "other", sourceShop: "a", gid }), false);
  assert.equal(await isCreatedForPairing(db, { shop: "t", sourceShop: "a", gid: "gid://shopify/DiscountCodeNode/2" }), false);
  assert.equal(await isCreatedForPairing(db, { shop: "t", sourceShop: "a", gid: null }), false);
});

// ── L8: concurrent transfers see each other's disk share ────────────────────
test("disk reservations: a transfer's check counts what the others still have to write", () => {
  const res = diskReservations();
  const a = res.reserve(0);
  const b = res.reserve(0);
  a.plan(600);
  b.plan(500);
  assert.equal(b.others(), 600);
  assert.equal(a.others(), 500);
  // 1,000 free, margin 100: alone b fits, with a's 600 still to come it doesn't
  assert.equal(diskHasRoom(1000, 500, 100), true);
  assert.equal(diskHasRoom(1000, 500 + b.others(), 100), false);
  a.wrote(400); // already on disk, so already out of the free space
  assert.equal(b.others(), 200);
  assert.equal(res.outstanding, 700);
  a.release();
  assert.equal(b.others(), 0);
  b.release();
  assert.equal(res.outstanding, 0);
});

// ── L10: collection image sent only when it differs ─────────────────────────
test("a collection image is sent on sync only when the file or alt text differs", () => {
  const src = { src: "https://cdn.shopify.com/s/files/1/0001/collections/summer.jpg?v=111", altText: "Summer" };
  assert.equal(sameImageFile(src.src, "https://cdn.shopify.com/s/files/1/9999/collections/summer.jpg?v=222"), true);
  assert.equal(collectionImageNeeded(src, { url: "https://cdn.shopify.com/s/files/1/9/collections/summer.jpg?v=2", altText: "Summer" }), false);
  assert.equal(collectionImageNeeded(src, { url: "https://cdn.shopify.com/s/files/1/9/collections/summer.jpg?v=2", altText: "" }), true);
  assert.equal(collectionImageNeeded(src, { url: "https://cdn.shopify.com/s/files/1/9/collections/winter.jpg", altText: "Summer" }), true);
  assert.equal(collectionImageNeeded(src, null), true);
  assert.equal(collectionImageNeeded(null, { url: "x.jpg" }), false);
  assert.equal(sameImageFile("", ""), false);
  // the backup's change check uses the same comparison
  assert.equal(collectionWouldChange({ title: "C", image: { src: "https://a/x/summer.jpg?v=1" } }, { title: "C", image: { src: "https://b/y/summer.jpg?v=9" } }), false);
});

// ── L4: each copied media input keeps its source node ───────────────────────
test("mediaInputs lists the source node of each copy input, in the same order", () => {
  const { copy, copySources, upload } = mediaInputs({
    media: {
      edges: [
        { node: { id: "m1", mediaContentType: "IMAGE", image: { url: "https://cdn/a.jpg" } } },
        { node: { id: "m2", mediaContentType: "VIDEO", filename: "v.mp4" } },
        { node: { id: "m3", mediaContentType: "IMAGE", image: { url: null } } },
        { node: { id: "m4", mediaContentType: "EXTERNAL_VIDEO", originUrl: "https://youtu.be/x" } },
      ],
    },
  });
  assert.equal(copy.length, 2);
  assert.deepEqual(copySources.map((m) => m.id), ["m1", "m4"]);
  assert.deepEqual(upload.map((m) => m.id), ["m2"]);
});
