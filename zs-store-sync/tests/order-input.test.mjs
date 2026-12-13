import { test } from "node:test";
import assert from "node:assert/strict";
import {
  orderCreateInput,
  orderLineItemInput,
  copiedFulfillmentStatus,
  orderFallbackInput,
  lineDiscountTotal,
  draftOrderInput,
  orderTransactionsInput,
} from "../app/lib/order-input.js";

const m = (amount, currencyCode = "EUR") => ({ shopMoney: { amount, currencyCode } });

const line = (over = {}) => ({
  title: "Shirt",
  quantity: 2,
  sku: "SH-1",
  variantTitle: "M",
  vendor: "Acme",
  requiresShipping: true,
  taxable: true,
  originalUnitPriceSet: m("20.00"),
  customAttributes: [{ key: "Engraving", value: "Hi" }, { key: "empty", value: "" }],
  taxLines: [{ title: "VAT", rate: 0.2, priceSet: m("8.00") }],
  discountAllocations: [{ allocatedAmountSet: m("5.00") }],
  ...over,
});

const order = (over = {}) => ({
  id: "gid://shopify/Order/1",
  name: "#1001",
  email: "a@b.c",
  currencyCode: "EUR",
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "FULFILLED",
  processedAt: "2024-01-02T03:04:05Z",
  tags: ["vip"],
  discountCodes: ["SAVE5"],
  taxesIncluded: false,
  customAttributes: [{ key: "gift", value: "yes" }],
  taxLines: [{ title: "VAT", rate: 0.2, priceSet: m("8.00") }],
  shippingLines: { edges: [{ node: { title: "Standard", code: "STD", discountedPriceSet: m("4.90"), taxLines: [] } }] },
  ...over,
});

test("never copied as open work for a fulfilment app", () => {
  for (const s of ["UNFULFILLED", "PARTIALLY_FULFILLED", "ON_HOLD", "IN_PROGRESS", "OPEN", "SCHEDULED", "FULFILLED", undefined]) {
    assert.equal(copiedFulfillmentStatus(s), "FULFILLED");
  }
  assert.equal(copiedFulfillmentStatus("RESTOCKED"), "RESTOCKED");
  const { order: o, notes } = orderCreateInput(order({ displayFulfillmentStatus: "UNFULFILLED" }), [line()]);
  assert.equal(o.fulfillmentStatus, "FULFILLED");
  assert.ok(o.tags.includes("zss-source-unfulfilled"));
  assert.match(notes[0], /unfulfilled/);
});

test("line items carry sku, variant link, properties and taxes; never giftCard", () => {
  const li = orderLineItemInput(line({ isGiftCard: true }), "EUR", "gid://shopify/ProductVariant/9");
  assert.equal(li.variantId, "gid://shopify/ProductVariant/9");
  assert.equal(li.sku, "SH-1");
  assert.deepEqual(li.priceSet, m("20.00"));
  assert.deepEqual(li.properties, [{ name: "Engraving", value: "Hi" }]);
  assert.deepEqual(li.taxLines, [{ title: "VAT", rate: "0.2", priceSet: m("8.00") }]);
  assert.equal("giftCard" in li, false);
});

test("taxes on lines are not repeated at order level", () => {
  const { order: o } = orderCreateInput(order(), [line()]);
  assert.equal(o.taxLines, undefined);
  const { order: o2 } = orderCreateInput(order(), [line({ taxLines: [] })]);
  assert.deepEqual(o2.taxLines, [{ title: "VAT", rate: "0.2", priceSet: m("8.00") }]);
});

test("discount becomes one fixed amount with the original code", () => {
  assert.equal(lineDiscountTotal([line(), line()]), 10);
  const { order: o } = orderCreateInput(order(), [line(), line()]);
  assert.deepEqual(o.discountCode, {
    itemFixedDiscountCode: { code: "SAVE5", amountSet: { shopMoney: { amount: "10.00", currencyCode: "EUR" } } },
  });
  const free = orderCreateInput(
    order({ shippingLines: { edges: [{ node: { title: "Std", discountedPriceSet: m("0.00") } }] } }),
    [line({ discountAllocations: [] })],
  ).order;
  assert.deepEqual(free.discountCode, { freeShippingDiscountCode: { code: "SAVE5" } });
});

test("shipping, customer, attributes, source id and money options", () => {
  const { order: o } = orderCreateInput(order(), [line()], {
    customerId: "gid://shopify/Customer/7",
    sourceTag: "zss-order-1",
  });
  assert.deepEqual(o.shippingLines, [{ title: "Standard", code: "STD", priceSet: m("4.90") }]);
  assert.deepEqual(o.customer, { toAssociate: { id: "gid://shopify/Customer/7" } });
  assert.deepEqual(o.customAttributes, [{ key: "gift", value: "yes" }]);
  assert.equal(o.sourceIdentifier, "#1001");
  assert.equal(o.financialStatus, "PAID");
  assert.ok(o.tags.includes("zss-order-1"));
  assert.equal(o.taxesIncluded, false);
});

test("cancelled orders are closed, tagged and explained in the note", () => {
  const { order: o } = orderCreateInput(
    order({ cancelledAt: "2024-02-03T00:00:00Z", cancelReason: "CUSTOMER", note: "fragile", displayFulfillmentStatus: "UNFULFILLED" }),
    [line()],
  );
  assert.equal(o.closedAt, "2024-02-03T00:00:00Z");
  assert.ok(o.tags.includes("zss-cancelled"));
  assert.match(o.note, /^Cancelled on the source store on 2024-02-03 \(customer\)\.\nfragile$/);
  assert.equal(o.fulfillmentStatus, "FULFILLED");
});

test("payments and refunds are recorded; fallback keeps the status", () => {
  const txs = [
    { kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", formattedGateway: "Shopify Payments", amountSet: m("50.00"), processedAt: "2024-01-02T03:04:05Z" },
    { kind: "REFUND", status: "SUCCESS", gateway: "shopify_payments", amountSet: m("50.00") },
    { kind: "SALE", status: "FAILURE", amountSet: m("50.00") },
    { kind: "SUGGESTED_REFUND", status: "SUCCESS", amountSet: m("1.00") },
  ];
  const { order: o, financialStatus } = orderCreateInput(order({ displayFinancialStatus: "REFUNDED", transactions: txs }), [line()], {
    companyLocationId: "gid://shopify/CompanyLocation/3",
  });
  assert.equal(o.financialStatus, undefined);
  assert.equal(financialStatus, "REFUNDED");
  assert.deepEqual(o.transactions.map((t) => [t.kind, t.gateway]), [
    ["SALE", "Shopify Payments (copied)"],
    ["REFUND", "shopify_payments (copied)"],
  ]);
  assert.equal(o.companyLocationId, "gid://shopify/CompanyLocation/3");
  const fb = orderFallbackInput(o, financialStatus);
  assert.equal(fb.transactions, undefined);
  assert.equal(fb.companyLocationId, undefined);
  assert.equal(fb.financialStatus, "REFUNDED");
  assert.equal(fb.fulfillmentStatus, "FULFILLED");
});

test("draft orders: B2B company and quoted price kept", () => {
  const pc = { companyId: "c", companyLocationId: "l", companyContactId: "k" };
  const input = draftOrderInput({}, [{ quantity: 1, originalUnitPriceSet: { shopMoney: { amount: "685.49", currencyCode: "USD" }, presentmentMoney: { amount: "675.21", currencyCode: "USD" } } }], {
    customerId: "cust",
    purchasingCompany: pc,
    variantIds: ["v"],
  });
  assert.deepEqual(input.purchasingEntity, { purchasingCompany: pc });
  assert.deepEqual(input.lineItems[0].priceOverride, { amount: "675.21", currencyCode: "USD" });
  const noContact = draftOrderInput({}, [], { customerId: "cust", purchasingCompany: { ...pc, companyContactId: null } });
  assert.deepEqual(noContact.purchasingEntity, { customerId: "cust" });
});

test("draft orders: variant link, discounts, shipping, customer", () => {
  const d = {
    email: "a@b.c",
    note2: "quote",
    tags: ["b2b"],
    taxExempt: true,
    appliedDiscount: { title: "Deal", value: 10, valueType: "PERCENTAGE" },
    shippingLine: { title: "Courier", originalPriceSet: m("7.00") },
    customAttributes: [{ key: "ref", value: "42" }],
  };
  const lines = [
    { title: "Linked", quantity: 1, priceOverride: { amount: "9.00", currencyCode: "EUR" } },
    { title: "Custom", quantity: 3, sku: "X", originalUnitPriceSet: m("2.50"), appliedDiscount: { value: 1, valueType: "FIXED_AMOUNT" } },
  ];
  const input = draftOrderInput(d, lines, {
    customerId: "gid://shopify/Customer/7",
    variantIds: ["gid://shopify/ProductVariant/1", null],
    sourceTag: "zss-draft-5",
  });
  assert.deepEqual(input.lineItems[0], {
    quantity: 1,
    variantId: "gid://shopify/ProductVariant/1",
    priceOverride: { amount: "9.00", currencyCode: "EUR" },
  });
  assert.deepEqual(input.lineItems[1], {
    quantity: 3,
    title: "Custom",
    sku: "X",
    originalUnitPriceWithCurrency: { amount: "2.50", currencyCode: "EUR" },
    appliedDiscount: { value: 1, valueType: "FIXED_AMOUNT" },
  });
  assert.deepEqual(input.appliedDiscount, { value: 10, valueType: "PERCENTAGE", title: "Deal" });
  assert.deepEqual(input.shippingLine, { title: "Courier", priceWithCurrency: { amount: "7.00", currencyCode: "EUR" } });
  assert.deepEqual(input.purchasingEntity, { customerId: "gid://shopify/Customer/7" });
  assert.deepEqual(input.tags, ["b2b", "zss-draft-5"]);
  assert.equal(input.taxExempt, true);
});

test("transactions: only SALE, CAPTURE (as SALE) and REFUND are recorded, never AUTHORIZATION or VOID", () => {
  const txs = [
    { kind: "AUTHORIZATION", status: "SUCCESS", gateway: "bogus", amountSet: m("20.00") },
    { kind: "CAPTURE", status: "SUCCESS", gateway: "bogus", amountSet: m("20.00") },
    { kind: "VOID", status: "SUCCESS", gateway: "bogus", amountSet: m("5.00") },
    { kind: "SALE", status: "SUCCESS", gateway: "manual", amountSet: m("10.00") },
    { kind: "REFUND", status: "SUCCESS", gateway: "manual", amountSet: m("3.00") },
    { kind: "REFUND", status: "PENDING", gateway: "manual", amountSet: m("1.00") },
  ];
  const out = orderTransactionsInput(txs, "EUR");
  assert.deepEqual(out.map((t) => [t.kind, t.amountSet.shopMoney.amount]), [
    ["SALE", "20.00"],
    ["SALE", "10.00"],
    ["REFUND", "3.00"],
  ]);
  assert.ok(out.every((t) => t.status === "SUCCESS" && !("parentId" in t)));
});
