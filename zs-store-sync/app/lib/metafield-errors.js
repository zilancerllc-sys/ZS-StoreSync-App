// Shopify rejects a whole write when one metafield in it is bad (a value that
// doesn't fit this store's definition, a reserved key, ...). Its userErrors
// name the offending entry by index: field: ["metafields", "3", "value"]
// (or ["product", "metafields", "3", "value"] under an input object). These
// helpers find those entries so only they are dropped and the rest resent.

// → the index of the metafield a userError points at, or null
export function metafieldErrorIndex(err) {
  const path = Array.isArray(err?.field) ? err.field.map(String) : [];
  for (let i = path.length - 2; i >= 0; i--) {
    if (path[i] === "metafields" && /^\d+$/.test(path[i + 1])) return Number(path[i + 1]);
  }
  return null;
}

// → { indexes: Set<number>, located: boolean } — located is true only when
// every error points at one metafield (anything else may be a problem with
// the item itself, which dropping metafields can't fix)
export function metafieldErrorIndexes(errs) {
  const indexes = new Set();
  let located = (errs || []).length > 0;
  for (const e of errs || []) {
    const i = metafieldErrorIndex(e);
    if (i == null) located = false;
    else indexes.add(i);
  }
  return { indexes, located };
}

// The metafields worth sending again after `errs`: the list without the
// entries the errors point at. null when the errors can't all be pinned to
// entries of this list (then the caller falls back to sending none).
export function keepGoodMetafields(list, errs) {
  if (!Array.isArray(list) || !list.length) return null;
  const { indexes, located } = metafieldErrorIndexes(errs);
  if (!located) return null;
  if ([...indexes].some((i) => i >= list.length)) return null;
  return list.filter((_, i) => !indexes.has(i));
}

// does any userError concern metafields (by path or by message)?
export function mentionsMetafields(errs) {
  return (errs || []).some(
    (e) => metafieldErrorIndex(e) != null ||
      (Array.isArray(e?.field) && e.field.map(String).includes("metafields")) ||
      /metafield/i.test(String(e?.message || "")),
  );
}
