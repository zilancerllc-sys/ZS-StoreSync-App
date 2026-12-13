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

// fetchPage(cursor) → DiscountRedeemCodeConnection
//   { pageInfo, edges[{node{code asyncUsageCount}}] }
// → [{ code, asyncUsageCount }]
export async function collectRedeemCodeNodes(fetchPage) {
  const nodes = [];
  let cursor = null;
  for (let page = 0; page < MAX_CODE_PAGES; page++) {
    const conn = await fetchPage(cursor);
    for (const e of conn?.edges || []) {
      if (e?.node?.code) nodes.push({ code: e.node.code, asyncUsageCount: Number(e.node.asyncUsageCount) || 0 });
    }
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) break;
  }
  return nodes;
}

export async function collectRedeemCodes(fetchPage) {
  return (await collectRedeemCodeNodes(fetchPage)).map((n) => n.code);
}

// usageLimit is per code (DiscountCodeBasicInput.usageLimit: "the maximum
// number of times that each code can be redeemed"). A code already used that
// many times on the source must not become redeemable again on the copy.
// → { codes: [code still usable], used: n left out }
export function usableCodes(nodes, usageLimit) {
  const limit = usageLimit == null ? null : Number(usageLimit);
  const codes = [];
  let used = 0;
  for (const n of nodes || []) {
    if (!n?.code) continue;
    if (limit != null && (Number(n.asyncUsageCount) || 0) >= limit) used++;
    else codes.push(n.code);
  }
  return { codes, used };
}

// Codes in `codes` that `have` (the copy's codes) lacks, case-insensitive,
// each once, in DiscountRedeemCodeInput batches.
export function missingCodeBatches(codes, have, size = CODE_BATCH) {
  const seen = new Set((have || []).map((c) => String(c).toLowerCase()));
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

// The codes still to add once the discount exists with `primary`, in
// DiscountRedeemCodeInput batches. Duplicates (case-insensitive, as Shopify
// compares codes) are sent once.
export function extraCodeBatches(codes, primary, size = CODE_BATCH) {
  return missingCodeBatches(codes, [String(primary || "")], size);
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
