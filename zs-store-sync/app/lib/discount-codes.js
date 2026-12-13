// app/lib/discount-codes.js
// Pieces of the discounts step (migrator.server.js) that are pure:
//  - every redeem code of a code discount, not only the first (bulk-generated
//    discounts carry hundreds or thousands of single-use codes);
//  - shipping destinations limited to countries;
//  - the "get Y" effect of a Buy X Get Y discount as a percentage OR a fixed
//    amount off each item.

// Shopify takes up to 250 codes per discountRedeemCodeBulkAdd call.
export const CODE_BATCH = 250;
// a generous ceiling so a broken cursor can never loop forever
const MAX_CODE_PAGES = 400;

// fetchPage(cursor) → DiscountRedeemCodeConnection { pageInfo, edges[{node{code}}] }
export async function collectRedeemCodes(fetchPage) {
  const codes = [];
  let cursor = null;
  for (let page = 0; page < MAX_CODE_PAGES; page++) {
    const conn = await fetchPage(cursor);
    for (const e of conn?.edges || []) if (e?.node?.code) codes.push(e.node.code);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) break;
  }
  return codes;
}

// The codes still to add once the discount exists with `primary`, in
// DiscountRedeemCodeInput batches. Duplicates (case-insensitive, as Shopify
// compares codes) are sent once.
export function extraCodeBatches(codes, primary, size = CODE_BATCH) {
  const seen = new Set([String(primary || "").toLowerCase()]);
  const rest = [];
  for (const c of codes || []) {
    const k = String(c).toLowerCase();
    if (!c || seen.has(k)) continue;
    seen.add(k);
    rest.push({ code: String(c) });
  }
  const out = [];
  for (let i = 0; i < rest.length; i += size) out.push(rest.slice(i, i + size));
  return out;
}

// source destinationSelection → DiscountShippingDestinationSelectionInput|null
export function shippingDestinationInput(sel) {
  if (sel?.__typename === "DiscountCountryAll") return { all: true };
  if (sel?.__typename === "DiscountCountries" && sel.countries?.length) {
    return { countries: { add: [...sel.countries] } };
  }
  return null;
}

// source DiscountOnQuantity.effect → DiscountEffectInput|null
export function bxgyEffectInput(effect) {
  if (effect?.__typename === "DiscountPercentage") {
    return { percentage: effect.percentage ?? 1 };
  }
  if (effect?.__typename === "DiscountAmount" && effect.amount?.amount != null) {
    return { amount: String(effect.amount.amount) };
  }
  return null;
}
