import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRestrictedContext,
  marketContextInput,
  contextGuard,
  topUpAllowed,
  codesNeedChecking,
  existingCodeCandidates,
  subscriptionGets,
  withoutSubscriptionFields,
} from "../app/lib/discount-context.js";
import { mediaToAdd, pairAddedMedia } from "../app/lib/media-plan.js";
import { slotLimiter, diskHasRoom, isTransientTransferError, DISK_FULL_ERROR } from "../app/lib/transfer-slots.js";
import { collectionWouldChange } from "../app/lib/backup-core.js";

// ── discount context ─────────────────────────────────────────────────────────
test("any context other than all buyers is a restriction (automatic too)", () => {
  assert.equal(isRestrictedContext(null), false);
  assert.equal(isRestrictedContext({ __typename: "DiscountBuyerSelectionAll" }), false);
  for (const k of ["DiscountCustomers", "DiscountCustomerSegments", "DiscountMarkets", "SomethingNew"]) {
    assert.equal(isRestrictedContext({ __typename: k }), true, k);
  }
});

test("a restricted source never goes out as all buyers or without a context", () => {
  const markets = { __typename: "DiscountMarkets" };
  assert.match(contextGuard(markets, { all: "ALL" }), /couldn't be copied/);
  assert.match(contextGuard(markets, undefined), /couldn't be copied/);
  assert.match(contextGuard(markets, {}), /couldn't be copied/);
  assert.equal(contextGuard(markets, { markets: { add: ["gid://shopify/Market/1"] } }), null);
  assert.equal(contextGuard({ __typename: "DiscountBuyerSelectionAll" }, { all: "ALL" }), null);
  assert.equal(contextGuard(null, undefined), null);
});

test("markets are matched by handle, then name; home market to home market", () => {
  const target = [
    { id: "T1", handle: "europe", name: "Europe" },
    { id: "T2", handle: "uk-2", name: "United Kingdom" },
    { id: "T0", handle: "home", name: "Home", primary: true },
  ];
  const all = marketContextInput(
    [{ handle: "europe", name: "EU" }, { handle: "uk", name: "United Kingdom" }, { handle: "us", name: "US", primary: true }],
    target,
  );
  assert.deepEqual(all.selection, { markets: { add: ["T1", "T2", "T0"] } });
  assert.match(all.warning, /same 3 market/);

  const some = marketContextInput([{ handle: "europe", name: "Europe" }, { handle: "jp", name: "Japan" }], target);
  assert.deepEqual(some.selection, { markets: { add: ["T1"] } });
  assert.match(some.warning, /"Japan"/);

  const none = marketContextInput([{ handle: "jp", name: "Japan" }], target);
  assert.ok(none.skip && !none.selection);
  assert.ok(marketContextInput([], target).skip);
  assert.ok(marketContextInput([{ handle: "europe" }], target, { more: true }).skip);
});

// ── partial-copy top-up guard ────────────────────────────────────────────────
test("codes are added only in a sync, and only to our copy or one with the source's title", () => {
  assert.equal(topUpAllowed({ mode: "migrate", createdByUs: true, existingTitle: "X", sourceTitle: "X" }), false);
  assert.equal(topUpAllowed({ mode: "dryrun", createdByUs: true }), false);
  assert.equal(topUpAllowed({ mode: "sync", createdByUs: true, existingTitle: "Other" }), true);
  assert.equal(topUpAllowed({ mode: "sync", createdByUs: false, existingTitle: " Black Friday ", sourceTitle: "black friday" }), true);
  assert.equal(topUpAllowed({ mode: "sync", createdByUs: false, existingTitle: "Staff codes", sourceTitle: "Black Friday" }), false);
  assert.equal(topUpAllowed({ mode: "sync", createdByUs: false, existingTitle: null, sourceTitle: "" }), false);
});

test("codes are paged only when the counts differ; a few more codes are looked up", () => {
  assert.equal(codesNeedChecking(500, 500), false);
  assert.equal(codesNeedChecking(250, 500), true);
  assert.equal(codesNeedChecking(null, 3), true);
  assert.deepEqual(existingCodeCandidates("B", "A", ["B", "C", "D", "E", "F"]), ["B", "A", "C", "D", "E"]);
  assert.deepEqual(existingCodeCandidates("SAVE", "save", []), ["SAVE"]);
});

test("subscription settings are copied when read, and can be dropped for a retry", () => {
  assert.deepEqual(subscriptionGets({ appliesOnSubscription: true, appliesOnOneTimePurchase: false }), {
    appliesOnSubscription: true,
    appliesOnOneTimePurchase: false,
  });
  assert.deepEqual(subscriptionGets({}), {});
  const input = {
    title: "t",
    recurringCycleLimit: 3,
    customerGets: { value: { percentage: 0.1 }, appliesOnSubscription: true, appliesOnOneTimePurchase: true },
  };
  assert.deepEqual(withoutSubscriptionFields(input), { title: "t", customerGets: { value: { percentage: 0.1 } } });
  assert.equal(input.recurringCycleLimit, 3); // not changed in place
  assert.equal(withoutSubscriptionFields({ title: "t", customerGets: { value: {} } }), null);
});

// ── product media on sync ────────────────────────────────────────────────────
const img = (name, id, status = "READY") => ({ id, mediaContentType: "IMAGE", status, image: { url: `https://cdn/x/${name}` } });

test("a replaced photo is added even though the product has as many media as the source", () => {
  const plan = mediaToAdd([img("a.jpg", "s1"), img("c.jpg", "s3")], [img("a.jpg", "t1"), img("b.jpg", "t2")]);
  assert.deepEqual(plan.add.map((m) => m.id), ["s3"]);
});

test("a source media an earlier sync added (renamed here) is not added again", () => {
  const links = new Map([["s2", "t9"]]);
  const plan = mediaToAdd([img("a.jpg", "s1"), img("b.jpg", "s2")], [img("a.jpg", "t1"), img("b-renamed.jpg", "t9")], links);
  assert.deepEqual(plan, { add: [], linked: 1 });
  // the added copy was removed since (Undo or by hand): added again
  const gone = mediaToAdd([img("a.jpg", "s1"), img("b.jpg", "s2")], [img("a.jpg", "t1")], links);
  assert.deepEqual(gone.add.map((m) => m.id), ["s2"]);
  // still waits while anything is processing
  assert.deepEqual(mediaToAdd([img("b.jpg", "s2")], [img("x.jpg", "t5", "PROCESSING")], links), { wait: 1 });
});

test("only media our own call created are claimed, paired with their source", () => {
  const sent = [img("a.jpg", "s1"), img("b.jpg", "s2")];
  assert.deepEqual(pairAddedMedia(sent, [{ id: "t1" }, { id: "t2" }]), [
    { sourceId: "s1", targetId: "t1" },
    { sourceId: "s2", targetId: "t2" },
  ]);
  // something else appeared too: only name matches count
  const fresh = [img("other.jpg", "t7"), { id: "t8", mediaContentType: "IMAGE", image: { url: "https://cdn/x/b_0b6f1c3e-1111-2222-3333-444455556666.jpg" } }, { id: "t9" }];
  assert.deepEqual(pairAddedMedia(sent, fresh), [{ sourceId: "s2", targetId: "t8" }]);
  assert.deepEqual(pairAddedMedia(sent, []), []);
});

// ── media transfers ──────────────────────────────────────────────────────────
test("a finished transfer hands its slot to the next waiter; the limit is never passed", async () => {
  const slots = slotLimiter(2);
  let active = 0;
  let peak = 0;
  const releases = [];
  const job = () =>
    slots.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => releases.push(r));
      active--;
    });
  const all = [job(), job(), job(), job()];
  await new Promise((r) => setImmediate(r));
  assert.equal(slots.running, 2);
  assert.equal(slots.waiting, 2);
  releases.shift()();
  // a new caller arriving right as the slot is handed over must wait too
  const late = job();
  await new Promise((r) => setImmediate(r));
  assert.equal(slots.running, 2);
  assert.ok(peak <= 2);
  while (releases.length || slots.running) {
    releases.shift()?.();
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all([...all, late]);
  assert.equal(peak, 2);
  assert.equal(slots.running, 0);
});

test("disk room is the file once plus the margin", () => {
  assert.equal(diskHasRoom(1000, 600, 300), true);
  assert.equal(diskHasRoom(1000, 800, 300), false);
});

test("disk-full and timeout errors are not counted against the file", () => {
  assert.equal(isTransientTransferError(DISK_FULL_ERROR), true);
  assert.equal(isTransientTransferError("The operation was aborted due to timeout"), true);
  assert.equal(isTransientTransferError("ENOSPC: no space left on device"), true);
  assert.equal(isTransientTransferError("download failed (HTTP 404)"), false);
  assert.equal(isTransientTransferError("larger than Shopify's 1024 MB limit"), false);
});

// ── collection backup ────────────────────────────────────────────────────────
test("a metaobject rule value is compared as this store's copy of the metaobject", () => {
  const rule = (v) => ({ appliedDisjunctively: false, rules: [{ column: "PRODUCT_METAFIELD_DEFINITION", relation: "EQUALS", condition: v }] });
  const snap = { title: "C", handle: "c", descriptionHtml: "", templateSuffix: null, seo: {}, ruleSet: rule("gid://shopify/Metaobject/T1") };
  const input = { title: "C", handle: "c", descriptionHtml: "" };
  const metaobjectIds = new Map([["gid://shopify/Metaobject/S1", "gid://shopify/Metaobject/T1"]]);
  assert.equal(collectionWouldChange(snap, input, rule("gid://shopify/Metaobject/S1"), undefined, { metaobjectIds }), false);
  assert.equal(collectionWouldChange(snap, input, rule("gid://shopify/Metaobject/S1")), true);
  assert.equal(collectionWouldChange(snap, input, rule("gid://shopify/Metaobject/S2"), undefined, { metaobjectIds }), true);
});
