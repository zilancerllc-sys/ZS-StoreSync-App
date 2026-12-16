// Reference metafield / metaobject field values moved to the target store's ids.

// A whole reference value (one gid, or a JSON list of gids for list.* types)
// mapped with mapGid(sourceGid) → target gid | null.
// { value, unresolved }: value is what can be written now (null when nothing
// resolved); unresolved counts the gids that didn't map. A list that only
// partly resolves is still written short now, and the caller keeps the full
// source value as pending so the second pass writes it again whole.
export async function remapReferenceList(type, value, mapGid) {
  const isList = String(type || "").startsWith("list.");
  let gids;
  if (isList) {
    try {
      gids = JSON.parse(String(value));
    } catch {
      return { value: null, unresolved: 0 };
    }
    if (!Array.isArray(gids)) return { value: null, unresolved: 0 };
  } else {
    gids = [value];
  }
  gids = gids.map((g) => String(g || "")).filter((g) => /^gid:\/\//.test(g));
  if (!gids.length) return { value: null, unresolved: 0 };
  const mapped = [];
  let unresolved = 0;
  for (const g of gids) {
    const t = await mapGid(g);
    if (t) mapped.push(t);
    else unresolved++;
  }
  if (!mapped.length) return { value: null, unresolved };
  return { value: isList ? JSON.stringify(mapped) : mapped[0], unresolved };
}

export const isShopGid = (gid) => /^gid:\/\/shopify\/Shop\//.test(String(gid || ""));

// Per-type counters for one data type's run, as the delta across it. A module
// that threw counts as one failure (so the run is "partial", not "completed")
// and is marked moduleFailed.
export function typeStats(before, after, moduleFailed = false) {
  const out = {
    created: after.created - before.created,
    updated: after.updated - before.updated,
    skipped: after.skipped - before.skipped,
    failed: after.failed - before.failed,
  };
  if (moduleFailed) out.moduleFailed = true;
  return out;
}

// Stock levels on a filtered run (Products › "only products matching"): only
// the inventory items of those products are written. allowed is null (no
// filter) or a Set of the filtered products' handles.
export function stockItemAllowed(allowed, productHandle) {
  if (!allowed) return true;
  return allowed.has(String(productHandle || ""));
}
