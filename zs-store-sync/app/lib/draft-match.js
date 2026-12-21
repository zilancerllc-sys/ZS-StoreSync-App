// Draft orders copied before tagging existed carry no zss marker, and a draft
// has no date that survives the copy (draftOrderCreate can't set createdAt),
// so name + email alone would also match this store's OWN draft with the same
// number. The copy keeps every line's quantity (lib/order-input.js
// draftLineItemInput), so the legacy match also needs the same lines.
//
// src / tgt: DraftOrder.lineItems connections ({ edges: [{ node: { quantity } }] }).
function quantities(conn) {
  return (conn?.edges || [])
    .map((e) => Number(e?.node?.quantity) || 0)
    .sort((a, b) => a - b);
}

export function sameDraftLines(src, tgt) {
  const a = quantities(src);
  const b = quantities(tgt);
  if (!a.length || a.length !== b.length) return false;
  return a.every((q, i) => q === b[i]);
}
