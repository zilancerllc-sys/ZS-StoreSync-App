// app/lib/product-match.js
// Which product / variant on this store a source one belongs to.
//
// A SKU alone doesn't prove it: two products can share one, and this store can
// have its own product with it. Writing to the wrong one overwrites a
// merchant's data, so anything that isn't clear is reported, never guessed.
import { sameSku } from "./sku-match.js";

const text = (v) => String(v ?? "").trim().toLowerCase();

// Products on this store that carry exactly this SKU: [{ id, handle, title, status }]
export function productsWithSku(nodes, sku) {
  const out = new Map();
  for (const n of nodes || []) {
    const v = n?.node ?? n;
    if (v?.product?.id && sameSku(v.sku, sku)) out.set(v.product.id, v.product);
  }
  return [...out.values()];
}

// No product here has the source product's handle. Is one of the products with
// its first SKU the same product under another handle?
//   candidates     productsWithSku(...) minus the ones whose handle belongs to
//                  another product of the source store (those are its copies)
//   sourceCount    how many source products carry the SKU
//   copiedByUs     (id) → true when this pairing created it here
//   claimed        Map(id → title) already used by another product of this run
// → { product } | { unsure: reason } | {} (nothing here: it can be created)
export function decideSkuMatch({ title, sku, candidates, sourceCount = 1, copiedByUs = () => false, claimed = new Map() }) {
  if (!candidates.length) return {};
  const names = candidates.slice(0, 3).map((c) => `"${c.title || c.handle}"`).join(", ");
  if (candidates.length > 1) return { unsure: `SKU ${sku} is on ${candidates.length} products on this store (${names})` };
  const [c] = candidates;
  if (sourceCount > 1) {
    return { unsure: `SKU ${sku} is on ${sourceCount} products on the source store, and ${names} on this store has it too` };
  }
  if (claimed.has(c.id)) return { unsure: `${names} on this store was already matched to ${claimed.get(c.id)}` };
  if (copiedByUs(c.id) || (text(title) && text(c.title) === text(title))) return { product: c };
  return { unsure: `SKU ${sku} is on ${names} on this store, which has another handle and title` };
}

// Pair each source variant with the variant of this store it updates: by its
// options first, then by a SKU that only one variant on each side has. A
// target variant is used once.
//   signature(v) → comparable text of a variant's options (or null)
// → { updates: [{ source, target }], creates: [source], unsure: [source] }
export function matchVariants(sources, targets, signature) {
  const taken = new Set();
  const pairs = new Map();
  const bySig = new Map();
  for (const t of targets) {
    const s = signature(t);
    if (s && !bySig.has(s)) bySig.set(s, t);
  }
  for (const v of sources) {
    const t = bySig.get(signature(v));
    if (t && !taken.has(t.id)) {
      pairs.set(v, t);
      taken.add(t.id);
    }
  }
  const creates = [];
  const unsure = [];
  for (const v of sources) {
    if (pairs.has(v)) continue;
    const here = targets.filter((t) => sameSku(t.sku, v.sku));
    const free = here.filter((t) => !taken.has(t.id));
    if (!free.length) creates.push(v);
    else if (here.length === 1 && sources.filter((s) => sameSku(s.sku, v.sku)).length === 1) {
      pairs.set(v, free[0]);
      taken.add(free[0].id);
    } else unsure.push(v);
  }
  return { updates: [...pairs].map(([source, target]) => ({ source, target })), creates, unsure };
}
