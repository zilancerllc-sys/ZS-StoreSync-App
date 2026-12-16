import { test } from "node:test";
import assert from "node:assert/strict";
import { newZoneId } from "../app/lib/shipping-core.js";
import { createdOptionId } from "../app/lib/market-shipping-core.js";
import { remapReferenceList, isShopGid, typeStats, stockItemAllowed } from "../app/lib/reference-remap.js";
import { orderCreateInput, copiedLineQuantity, refundedQuantities, lineDiscountTotal, needsRefundRead } from "../app/lib/order-input.js";
import { shippingDestinationInput } from "../app/lib/discount-codes.js";
import { countsAsModuleFailure, isDryRunBlocked, DRY_RUN_BLOCKED } from "../app/lib/dry-run-plan.js";
import { requeueRows } from "../app/lib/inventory-guards.js";

const grp = (groupId, locs, zones) => ({ groupId, locationIds: new Set(locs), zones });

test("S1: Undo records only the new zone in the target group, never a same-name zone elsewhere", () => {
  const before = [grp("G1", ["L1"], [{ id: "Z1", name: "Europe" }]), grp("G2", ["L2"], [])];
  const after = [grp("G1", ["L1"], [{ id: "Z1", name: "Europe" }]), grp("G2", ["L2"], [{ id: "Z9", name: "Europe" }])];
  assert.equal(newZoneId(before, after, { groupId: "G2", locationIds: ["L2"], name: "Europe" }), "Z9");
  // the zone landed nowhere new in G2 → nothing recorded (the merchant's Z1 is not)
  assert.equal(newZoneId(before, before, { groupId: "G2", locationIds: ["L2"], name: "Europe" }), null);
  // a brand-new group holding the locations
  const after2 = [...before, grp("G3", ["L3"], [{ id: "Z5", name: "Europe" }])];
  assert.equal(newZoneId(before, after2, { groupId: null, locationIds: ["L3"], name: "europe" }), "Z5");
  // two new ids: only the same name counts
  const after3 = [grp("G1", ["L1"], [{ id: "Z1", name: "Europe" }, { id: "Z2", name: "Asia" }, { id: "Z3", name: "Africa" }])];
  assert.equal(newZoneId(before, after3, { groupId: "G1", name: "Asia" }), "Z2");
  assert.equal(newZoneId(before, after3, { groupId: "G1", name: "Oceania" }), null);
});

test("M6: the created market option is the id that wasn't there before", () => {
  const before = new Set(Array.from({ length: 150 }, (_, i) => `O${i}`));
  const after = [...[...before].map((id) => ({ id, __typename: "DeliveryFlatRateOptionDefinition", name: "Std" })),
    { id: "NEW", __typename: "DeliveryFlatRateOptionDefinition", name: "Express" }];
  assert.equal(createdOptionId(before, after, "flatRate:express"), "NEW");
  assert.equal(createdOptionId(before, [...before].map((id) => ({ id })), "flatRate:x"), null);
  // two new: the matching kind + name only
  const two = [{ id: "A", __typename: "DeliveryFlatRateOptionDefinition", name: "Express" }, { id: "B", __typename: "DeliveryFlatRateOptionDefinition", name: "Other" }];
  assert.equal(createdOptionId([], two, "flatRate:express"), "A");
  // ids only (mutation fallback list): one new id still counts
  assert.equal(createdOptionId(["X"], [{ id: "X" }, { id: "Y" }], "flatRate:express"), "Y");
});

test("M3: a partly resolved list keeps what mapped and reports the rest", async () => {
  const map = async (g) => (g.endsWith("/1") ? "gid://shopify/Product/101" : null);
  const r = await remapReferenceList("list.product_reference", JSON.stringify(["gid://shopify/Product/1", "gid://shopify/Product/2"]), map);
  assert.deepEqual(r, { value: JSON.stringify(["gid://shopify/Product/101"]), unresolved: 1 });
  const none = await remapReferenceList("product_reference", "gid://shopify/Product/2", map);
  assert.deepEqual(none, { value: null, unresolved: 1 });
  const all = await remapReferenceList("product_reference", "gid://shopify/Product/1", map);
  assert.deepEqual(all, { value: "gid://shopify/Product/101", unresolved: 0 });
  assert.deepEqual(await remapReferenceList("list.product_reference", "not json", map), { value: null, unresolved: 0 });
});

test("M4: the shop owner gid is recognised for the late reference pass", () => {
  assert.equal(isShopGid("gid://shopify/Shop/123"), true);
  assert.equal(isShopGid("gid://shopify/Product/123"), false);
  assert.equal(isShopGid(null), false);
});

test("M1: a module that threw counts as a failure and is marked", () => {
  const before = { created: 1, updated: 0, skipped: 2, failed: 0 };
  const after = { created: 3, updated: 0, skipped: 2, failed: 1 };
  assert.deepEqual(typeStats(before, after, true), { created: 2, updated: 0, skipped: 0, failed: 1, moduleFailed: true });
  assert.equal("moduleFailed" in typeStats(before, after), false);
});

test("M5: a filtered run sets stock on the filtered products only", () => {
  assert.equal(stockItemAllowed(null, "any"), true);
  const allowed = new Set(["shirt"]);
  assert.equal(stockItemAllowed(allowed, "shirt"), true);
  assert.equal(stockItemAllowed(allowed, "hat"), false);
  assert.equal(stockItemAllowed(allowed, undefined), false);
});

const line = (o = {}) => ({
  id: "gid://shopify/LineItem/1",
  title: "Tee",
  quantity: 3,
  currentQuantity: 3,
  originalUnitPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
  discountAllocations: [],
  ...o,
});

test("M7: copied quantity = current units + refunded units; 0 is not turned into 1", () => {
  assert.equal(copiedLineQuantity(line({ currentQuantity: 2 })), 2); // one removed by an edit
  assert.equal(copiedLineQuantity(line({ currentQuantity: 1 }), 2), 3); // two refunded: kept with the REFUND
  assert.equal(copiedLineQuantity(line({ currentQuantity: 0 })), 0);
  assert.equal(copiedLineQuantity(line({ currentQuantity: 0 }), 9), 3); // never above the ordered quantity
  assert.equal(copiedLineQuantity({ quantity: 2 }), 2); // older read without currentQuantity
  assert.equal(copiedLineQuantity({ quantity: 0 }), 0);
  const refunds = [
    { refundLineItems: { nodes: [{ quantity: 1, lineItem: { id: "L1" } }, { quantity: 2, lineItem: { id: "L2" } }] } },
    { refundLineItems: { nodes: [{ quantity: 1, lineItem: { id: "L1" } }] } },
  ];
  const m = refundedQuantities(refunds);
  assert.equal(m.get("L1"), 2);
  assert.equal(m.get("L2"), 2);
});

test("M7: a line removed by an edit is left off (with its discount); refunded units stay next to the REFUND", () => {
  const o = {
    currencyCode: "USD",
    displayFinancialStatus: "PARTIALLY_REFUNDED",
    transactions: [
      { kind: "SALE", status: "SUCCESS", amountSet: { shopMoney: { amount: "30.00", currencyCode: "USD" } } },
      { kind: "REFUND", status: "SUCCESS", amountSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } } },
    ],
  };
  const removed = line({
    id: "L2", title: "Cap", quantity: 1, currentQuantity: 0,
    discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: "2.00", currencyCode: "USD" } } }],
  });
  const kept = line({ id: "L1", currentQuantity: 2 });
  const { order, notes } = orderCreateInput(o, [kept, removed], {
    refunded: new Map([["L1", 1]]),
    variantIds: ["V1", "V2"],
  });
  assert.equal(order.lineItems.length, 1);
  assert.equal(order.lineItems[0].quantity, 3);
  assert.equal(order.lineItems[0].variantId, "V1");
  assert.equal(order.discountCode, undefined);
  assert.ok(notes.some((n) => /removed/.test(n)));
  // paid 30 − refunded 10 = 20 net, against 3 × 10 sold and 1 × 10 refunded
  assert.equal(order.transactions.length, 2);
});

test("L12: discounts round to the currency's minor units (KWD has 3)", () => {
  const l = line({ discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: "1.2345", currencyCode: "KWD" } } }] });
  assert.equal(lineDiscountTotal([l], "KWD"), 1.235);
  assert.equal(lineDiscountTotal([l], "USD"), 1.23);
  assert.equal(lineDiscountTotal([l], "JPY"), 1);
  const { order } = orderCreateInput({ currencyCode: "KWD" }, [l]);
  assert.equal(order.discountCode.itemFixedDiscountCode.amountSet.shopMoney.amount, "1.235");
});

test("L9: free shipping keeps 'rest of the world'", () => {
  assert.deepEqual(shippingDestinationInput({ __typename: "DiscountCountries", countries: ["US"], includeRestOfWorld: true }), {
    countries: { add: ["US"], includeRestOfWorld: true },
  });
  assert.deepEqual(shippingDestinationInput({ __typename: "DiscountCountries", countries: [], includeRestOfWorld: true }), {
    countries: { add: [], includeRestOfWorld: true },
  });
  assert.deepEqual(shippingDestinationInput({ __typename: "DiscountCountries", countries: ["CA"] }), { countries: { add: ["CA"] } });
  assert.equal(shippingDestinationInput({ __typename: "DiscountCountries", countries: [], includeRestOfWorld: false }), null);
});

test("L19: claimed live-stock rows go back on the queue unchanged", () => {
  const at = new Date("2026-12-14T10:00:00Z");
  assert.deepEqual(requeueRows([{ id: "x", ownerShop: "a", sourceShop: "b", inventoryItemId: 5, createdAt: at }, { id: "y" }]), [
    { ownerShop: "a", sourceShop: "b", inventoryItemId: "5", createdAt: at },
  ]);
});

test("M7 follow-up: a cancelled unpaid order is copied at its ordered quantities, closed and tagged", () => {
  const o = {
    currencyCode: "USD",
    displayFinancialStatus: "VOIDED",
    cancelledAt: "2026-12-01T10:00:00Z",
    cancelReason: "CUSTOMER",
    transactions: [],
  };
  const lines = [line({ id: "L1", currentQuantity: 0 }), line({ id: "L2", quantity: 1, currentQuantity: 0 })];
  assert.equal(needsRefundRead(o, lines), false);
  const { order } = orderCreateInput(o, lines, { variantIds: ["V1", "V2"] });
  assert.deepEqual(order.lineItems.map((l) => l.quantity), [3, 1]);
  assert.ok(order.tags.includes("zss-cancelled"));
  assert.match(order.note, /^Cancelled on the source store/);
});

test("M7 follow-up: a $0 refund (no REFUND transaction) is read and its units kept", () => {
  const o = { currencyCode: "USD", displayFinancialStatus: "PAID", transactions: [] };
  const lines = [line({ id: "L1", currentQuantity: 1 })];
  assert.equal(needsRefundRead(o, lines), true); // fewer units now than ordered
  const refunded = refundedQuantities([{ refundLineItems: { nodes: [{ quantity: 2, lineItem: { id: "L1" } }] } }]);
  const { order } = orderCreateInput(o, lines, { refunded });
  assert.equal(order.lineItems[0].quantity, 3);
});

test("M7 follow-up: a line removed by an edit is still dropped; untouched orders skip the refund read", () => {
  const o = { currencyCode: "USD", displayFinancialStatus: "PAID", transactions: [] };
  const lines = [line({ id: "L1" }), line({ id: "L2", quantity: 2, currentQuantity: 0 })];
  assert.equal(needsRefundRead(o, lines), true);
  const { order } = orderCreateInput(o, lines, { refunded: new Map() });
  assert.equal(order.lineItems.length, 1);
  assert.equal(order.lineItems[0].quantity, 3);
  assert.equal(needsRefundRead(o, [line()]), false);
  assert.equal(needsRefundRead({ displayFinancialStatus: "PARTIALLY_REFUNDED" }, [line()]), true);
});

test("M2 follow-up: the dry run's write guard is not a module failure", () => {
  const guard = new Error(DRY_RUN_BLOCKED);
  assert.equal(isDryRunBlocked(guard), true);
  assert.equal(countsAsModuleFailure(guard, true), false);
  assert.equal(countsAsModuleFailure(guard, false), true);
  assert.equal(countsAsModuleFailure(new Error("Throttled"), true), true);
});
