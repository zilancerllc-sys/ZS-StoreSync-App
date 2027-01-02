// Shopify's `sku:` search is a tokenised match, not an equality test: "AB-1"
// also finds "AB-10" and "ab 1 x". Taking the first hit linked products,
// variants and discounts to the wrong item. Keep only exact matches (trimmed,
// case kept, as SKUs are compared everywhere else in the app).
export function sameSku(a, b) {
  const x = String(a ?? "").trim();
  return x !== "" && x === String(b ?? "").trim();
}

// The node with exactly this SKU when there is only one; null when none has it
// or several do (then it isn't known which one is meant).
export function onlySkuHit(nodes, sku) {
  const hits = (nodes || []).map((n) => n?.node ?? n).filter((v) => sameSku(v?.sku, sku));
  return hits.length === 1 ? hits[0] : null;
}

// First node whose sku equals `sku`, or null. `nodes` may be plain nodes or
// connection edges ({ node }).
export function exactSkuHit(nodes, sku) {
  for (const n of nodes || []) {
    const v = n?.node ?? n;
    if (sameSku(v?.sku, sku)) return v;
  }
  return null;
}
