// app/lib/order-input.js
// Turns a source order (as read by Q_ORDERS in migrator.server.js) into the
// OrderCreateOrderInput for the target store. Pure, so it can be tested.
//
// Rules for a historical copy:
//  - it must never look like work for a fulfilment app (3PL, ShipStation…):
//    every copied order is created FULFILLED (RESTOCKED when the source was
//    restocked), whatever the source said. An order still open on the source
//    is fulfilled THERE; a second, "unfulfilled" copy here would be shipped
//    twice. The original status is kept as a tag so it can still be found.
//  - orderCreate has no "cancelled" input: a cancelled order is closed and
//    tagged, with the cancel date and reason at the top of its note.
//  - money is copied as-is (shop currency of the source); the caller warns
//    when the stores' currencies differ.

// financial statuses accepted by OrderCreateOrderInput
const FIN_STATUS = new Set([
  "PENDING",
  "AUTHORIZED",
  "PARTIALLY_PAID",
  "PAID",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "VOIDED",
]);

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// Minor units of a currency (JPY 0, USD 2, KWD/BHD/JOD/OMR/TND 3).
function decimalsOf(currencyCode) {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: currencyCode || "USD" }).resolvedOptions()
      .maximumFractionDigits;
  } catch {
    return 2;
  }
}

// Source refunds → Map(lineItem id → units refunded).
export function refundedQuantities(refunds) {
  const out = new Map();
  for (const r of refunds || []) {
    const items = r?.refundLineItems?.nodes || (r?.refundLineItems?.edges || []).map((e) => e.node) || [];
    for (const rli of items) {
      const id = rli?.lineItem?.id;
      if (!id) continue;
      out.set(id, (out.get(id) || 0) + num(rli.quantity));
    }
  }
  return out;
}

// How many units a copied line carries: what is on the order now
// (currentQuantity — units taken off by an order edit are gone) plus the units
// that were refunded, because the copy records the source's REFUND
// transactions: the refunded units stay on the copy as sold-then-refunded, so
// paid − refunded matches the source. 0 → the line isn't copied.
export function copiedLineQuantity(li, refunded = 0) {
  if (li?.currentQuantity == null) {
    // older reads without currentQuantity: the ordered quantity
    return li?.quantity == null ? 1 : Math.max(0, Math.round(num(li.quantity)));
  }
  const n = Math.round(num(li.currentQuantity) + num(refunded));
  return Math.max(0, Math.min(n, li.quantity == null ? n : Math.round(num(li.quantity))));
}

// the quantity the line was ordered with (a cancelled order's copy)
export function orderedQuantity(li) {
  return Math.round(num(li?.quantity)) || 1;
}

// Whether the source order's refunds must be read before its lines are
// copied: a refund shows in its status or transactions, or a line has fewer
// units now than ordered (a $0 refund, or an edit — told apart by the read).
export function needsRefundRead(o, lines) {
  if (o?.cancelledAt) return false; // copied at the ordered quantities
  if (/REFUNDED/.test(o?.displayFinancialStatus || "")) return true;
  if ((o?.transactions || []).some((t) => t?.kind === "REFUND")) return true;
  return (lines || []).some((li) => li?.currentQuantity != null && num(li.currentQuantity) < num(li.quantity));
}

function money(set, fallbackCurrency) {
  const m = set?.shopMoney;
  if (m?.amount == null) return null;
  return {
    shopMoney: {
      amount: String(m.amount),
      currencyCode: m.currencyCode || fallbackCurrency,
    },
  };
}

function taxLinesInput(lines, currency) {
  return (lines || [])
    .filter((t) => t && t.title)
    .map((t) => {
      const out = { title: String(t.title), rate: String(t.rate ?? 0) };
      const p = money(t.priceSet, currency);
      if (p) out.priceSet = p;
      if (t.channelLiable != null) out.channelLiable = !!t.channelLiable;
      return out;
    });
}

const tagSafe = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// "FULFILLED" / "RESTOCKED" — the only values a copy is ever created with.
export function copiedFulfillmentStatus(displayStatus) {
  return displayStatus === "RESTOCKED" ? "RESTOCKED" : "FULFILLED";
}

// Kinds recorded on a copy. Recording a transaction on orderCreate moves no
// money; the gateway is marked "(copied)" so nobody mistakes it for a live
// payment on this store. OrderCreateOrderTransactionInput (2026-10) has no
// parent link, so a CAPTURE (which needs its AUTHORIZATION as parent) is
// recorded as the SALE it amounted to. AUTHORIZATION and VOID are never
// recorded: an authorization on the copy would look like money still to be
// captured, and a void has nothing to point at.
const TX_KIND_ON_COPY = { SALE: "SALE", CAPTURE: "SALE", REFUND: "REFUND" };

// The source's successful payments and refunds, so the copy shows the same
// paid / refunded amounts instead of a bare status.
export function orderTransactionsInput(txs, currency) {
  return (txs || [])
    .filter((t) => t && t.status === "SUCCESS" && TX_KIND_ON_COPY[t.kind])
    .map((t) => {
      const amountSet = money(t.amountSet, currency);
      if (!amountSet) return null;
      const name = t.formattedGateway || t.gateway || "manual";
      const out = { kind: TX_KIND_ON_COPY[t.kind], status: "SUCCESS", amountSet, gateway: `${name} (copied)` };
      if (t.processedAt) out.processedAt = t.processedAt;
      return out;
    })
    .filter(Boolean);
}

// One line item. `variantId`: the matching target variant, when one was found.
export function orderLineItemInput(li, currency, variantId = null, quantity = null) {
  const item = { title: li.title || "Item", quantity: quantity ?? copiedLineQuantity(li) };
  const price = money(li.originalUnitPriceSet, currency);
  if (price) item.priceSet = price;
  if (li.sku) item.sku = li.sku;
  if (li.variantTitle) item.variantTitle = li.variantTitle;
  if (li.vendor) item.vendor = li.vendor;
  if (li.requiresShipping != null) item.requiresShipping = !!li.requiresShipping;
  if (li.taxable != null) item.taxable = !!li.taxable;
  if (variantId) item.variantId = variantId;
  const props = (li.customAttributes || [])
    .filter((a) => a?.key && a.value != null && a.value !== "")
    .map((a) => ({ name: String(a.key), value: String(a.value) }));
  if (props.length) item.properties = props;
  const tax = taxLinesInput(li.taxLines, currency);
  if (tax.length) item.taxLines = tax;
  // never `giftCard: true`: that would issue a NEW, spendable gift card
  return item;
}

// Every discount allocated to the line items, as one amount.
export function lineDiscountTotal(lines, currency = null) {
  let total = 0;
  for (const li of lines || []) {
    for (const a of li.discountAllocations || []) {
      total += num(a?.allocatedAmountSet?.shopMoney?.amount);
    }
  }
  const f = 10 ** decimalsOf(currency || lines?.[0]?.discountAllocations?.[0]?.allocatedAmountSet?.shopMoney?.currencyCode);
  return Math.round((total + Number.EPSILON) * f) / f;
}

// o: the source order; lines: its line item nodes (all pages);
// opts: { customerId, variantIds: [id|null per line], sourceTag,
//         refunded: Map(lineItem id → units refunded) }
// → { order, notes: [short English strings for the log] }
export function orderCreateInput(o, lines, opts = {}) {
  const currency = o.currencyCode;
  const notes = [];
  const variantIds = opts.variantIds || [];
  const refunded = opts.refunded || new Map();
  // lines removed by an order edit (nothing left, nothing refunded) are not
  // copied, nor is their discount. A cancelled order is copied as it was
  // ordered (every line at its ordered quantity), closed and tagged — its
  // cancel takes the units off whether or not money went back.
  const kept = [];
  (lines || []).forEach((li, i) => {
    const qty = o.cancelledAt ? orderedQuantity(li) : copiedLineQuantity(li, refunded.get(li?.id) || 0);
    if (qty > 0) kept.push({ li, qty, variantId: variantIds[i] || null });
  });
  if (kept.length < (lines || []).length) {
    notes.push(`${(lines || []).length - kept.length} line(s) removed on the source store, not copied`);
  }
  lines = kept.map((k) => k.li);
  const lineItems = kept.map((k) => orderLineItemInput(k.li, currency, k.variantId, k.qty));

  const tags = [...(o.tags || [])];
  if (opts.sourceTag) tags.push(opts.sourceTag);

  const fulfillmentStatus = copiedFulfillmentStatus(o.displayFulfillmentStatus);
  if (
    o.displayFulfillmentStatus &&
    o.displayFulfillmentStatus !== "FULFILLED" &&
    o.displayFulfillmentStatus !== "RESTOCKED"
  ) {
    tags.push(`zss-source-${tagSafe(o.displayFulfillmentStatus)}`);
    if (!o.cancelledAt && o.displayFulfillmentStatus !== "FULFILLMENT_NOT_REQUIRED") {
      notes.push(`was ${o.displayFulfillmentStatus.toLowerCase().replace(/_/g, " ")} on the source store, copied as fulfilled`);
    }
  }

  let note = o.note || "";
  let closedAt = o.closedAt || undefined;
  if (o.cancelledAt) {
    tags.push("zss-cancelled");
    const reason = o.cancelReason ? ` (${String(o.cancelReason).toLowerCase()})` : "";
    const line = `Cancelled on the source store on ${String(o.cancelledAt).slice(0, 10)}${reason}.`;
    note = note ? `${line}\n${note}` : line;
    closedAt = closedAt || o.cancelledAt;
    notes.push("cancelled on the source store: closed and tagged zss-cancelled");
  }

  const order = {
    email: o.email || undefined,
    phone: o.phone || undefined,
    note: note || undefined,
    poNumber: o.poNumber || undefined,
    tags,
    currency: currency || undefined,
    lineItems,
    // keep the original order date, so reports on this store line up
    processedAt: o.processedAt || undefined,
    closedAt,
    fulfillmentStatus,
    sourceIdentifier: o.sourceIdentifier || o.name || undefined,
  };
  if (o.taxesIncluded != null) order.taxesIncluded = !!o.taxesIncluded;
  // With the source's transactions Shopify works the status out itself;
  // financialStatus is the fallback when they can't be recorded.
  const financialStatus = FIN_STATUS.has(o.displayFinancialStatus) ? o.displayFinancialStatus : undefined;
  const transactions = orderTransactionsInput(o.transactions, currency);
  if (transactions.length) order.transactions = transactions;
  else if (financialStatus) order.financialStatus = financialStatus;
  if (opts.customerId) {
    order.customer = { toAssociate: { id: opts.customerId } };
  }
  if (opts.companyLocationId) order.companyLocationId = opts.companyLocationId;

  const attrs = (o.customAttributes || [])
    .filter((a) => a?.key && a.value != null && a.value !== "")
    .map((a) => ({ key: String(a.key), value: String(a.value) }));
  if (attrs.length) order.customAttributes = attrs;

  // shipping at the price actually charged (after any shipping discount)
  const shipping = (o.shippingLines?.edges || o.shippingLines || [])
    .map((e) => e?.node || e)
    .filter((s) => s && s.title)
    .map((s) => {
      const priceSet = money(s.discountedPriceSet || s.originalPriceSet, currency) || {
        shopMoney: { amount: "0", currencyCode: currency },
      };
      const out = { title: s.title, priceSet };
      if (s.code) out.code = s.code;
      if (s.source) out.source = s.source;
      const tax = taxLinesInput(s.taxLines, currency);
      if (tax.length) out.taxLines = tax;
      return out;
    });
  if (shipping.length) order.shippingLines = shipping;

  // Taxes sit on the lines they were charged on; only an order whose tax
  // isn't broken down per line gets it at order level (never both — that
  // would count it twice).
  const linesTaxed =
    lineItems.some((l) => l.taxLines?.length) || shipping.some((s) => s.taxLines?.length);
  if (!linesTaxed) {
    const tax = taxLinesInput(o.taxLines, currency);
    if (tax.length) order.taxLines = tax;
  }

  // One discount, as a fixed amount: the sum of what was taken off the items,
  // so the copy's total matches the original whatever kind of discount it was.
  const code = (o.discountCodes || [])[0] || o.discountCode || null;
  const itemDiscount = lineDiscountTotal(lines, currency);
  if (itemDiscount > 0) {
    order.discountCode = {
      itemFixedDiscountCode: {
        code: code || "Discount",
        amountSet: { shopMoney: { amount: itemDiscount.toFixed(decimalsOf(currency)), currencyCode: currency } },
      },
    };
  } else if (code && shipping.length && shipping.every((s) => num(s.priceSet.shopMoney.amount) === 0)) {
    order.discountCode = { freeShippingDiscountCode: { code } };
  }

  for (const k of Object.keys(order)) if (order[k] === undefined) delete order[k];
  return { order, notes, financialStatus };
}

// The same order without the parts a store may refuse (recorded transactions,
// the B2B location), for one retry. Never drops the fulfilled status.
export function orderFallbackInput(order, financialStatus) {
  const { transactions, companyLocationId, ...rest } = order;
  void transactions;
  void companyLocationId;
  if (financialStatus) rest.financialStatus = financialStatus;
  return rest;
}

// ── Draft orders ─────────────────────────────────────────────────────────────
function attributesInput(list) {
  return (list || [])
    .filter((a) => a?.key && a.value != null && a.value !== "")
    .map((a) => ({ key: String(a.key), value: String(a.value) }));
}

function appliedDiscountInput(d) {
  if (!d || d.value == null || !d.valueType) return null;
  const out = { value: Number(d.value), valueType: d.valueType };
  if (d.title) out.title = String(d.title);
  if (d.description) out.description = String(d.description);
  return out;
}

function moneyInput(m) {
  return m?.amount != null && m.currencyCode
    ? { amount: String(m.amount), currencyCode: m.currencyCode }
    : null;
}

// One draft line. Linked to this store's variant when one was found, at the
// price the source quoted (its override, else its unit price, which already
// includes any B2B catalog price) — this store's own price may differ;
// otherwise a custom item with the original title and price.
export function draftLineItemInput(li, variantId = null) {
  const item = { quantity: li.quantity || 1 };
  if (variantId) {
    item.variantId = variantId;
    const override =
      moneyInput(li.priceOverride) ||
      moneyInput(li.originalUnitPriceSet?.presentmentMoney) ||
      moneyInput(li.originalUnitPriceSet?.shopMoney);
    if (override) item.priceOverride = override;
  } else {
    item.title = li.title || "Item";
    const price = moneyInput(li.originalUnitPriceSet?.shopMoney);
    if (price) item.originalUnitPriceWithCurrency = price;
    if (li.sku) item.sku = li.sku;
    if (li.taxable != null) item.taxable = !!li.taxable;
    if (li.requiresShipping != null) item.requiresShipping = !!li.requiresShipping;
  }
  const disc = appliedDiscountInput(li.appliedDiscount);
  if (disc) item.appliedDiscount = disc;
  const attrs = attributesInput(li.customAttributes);
  if (attrs.length) item.customAttributes = attrs;
  return item;
}

// d: source draft order; lines: its line nodes (all pages);
// opts: { customerId, variantIds, sourceTag } → DraftOrderInput (no addresses)
export function draftOrderInput(d, lines, opts = {}) {
  const variantIds = opts.variantIds || [];
  const input = {
    email: d.email || undefined,
    phone: d.phone || undefined,
    note: d.note2 || undefined,
    poNumber: d.poNumber || undefined,
    tags: [...(d.tags || []), ...(opts.sourceTag ? [opts.sourceTag] : [])],
    lineItems: (lines || []).map((li, i) => draftLineItemInput(li, variantIds[i] || null)),
  };
  if (d.taxExempt) input.taxExempt = true;
  const disc = appliedDiscountInput(d.appliedDiscount);
  if (disc) input.appliedDiscount = disc;
  const attrs = attributesInput(d.customAttributes);
  if (attrs.length) input.customAttributes = attrs;
  const s = d.shippingLine;
  if (s?.title) {
    // the original price: the draft's own discount is copied separately
    const price = moneyInput(s.originalPriceSet?.shopMoney);
    input.shippingLine = { title: s.title, ...(price ? { priceWithCurrency: price } : {}) };
  }
  // a B2B draft keeps its company, location and contact; else its customer
  const pc = opts.purchasingCompany;
  if (pc?.companyId && pc.companyLocationId && pc.companyContactId) {
    input.purchasingEntity = { purchasingCompany: pc };
  } else if (opts.customerId) {
    input.purchasingEntity = { customerId: opts.customerId };
  }
  for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
  return input;
}
