// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — live stock sync: what to write, and when to refuse
//
//  Pure, so every guard is unit-tested. The server side (live-inventory.server)
//  reads the source and target and hands both here; only the returned writes
//  are sent to Shopify.
//
//  Guards (a stock app that zeroes a store is the worst outcome in this
//  category, so they err on the side of writing nothing):
//    - a source item that errored or returned no quantity is skipped, never
//      treated as 0
//    - a negative source quantity (oversold) is written as 0, never negative
//    - an unmatched or ambiguous variant (same SKU twice) is skipped
//    - unchanged quantities are not written (also stops sync loops)
//    - if one batch would set more than `maxZeroPerBatch` variants from >0 to
//      0, or change any one level by more than `maxUnitChange` units, NOTHING
//      in the batch is written and the sync pauses until the merchant looks
// ═════════════════════════════════════════════════════════════════════════════

export const DEFAULT_GUARDS = { maxZeroPerBatch: 20, maxUnitChange: 1000 };

export function normalizeGuards(input = {}) {
  const int = (v, d, min, max) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    maxZeroPerBatch: int(input.maxZeroPerBatch, DEFAULT_GUARDS.maxZeroPerBatch, 1, 10000),
    maxUnitChange: int(input.maxUnitChange, DEFAULT_GUARDS.maxUnitChange, 1, 1000000),
  };
}

// What the Rules page accepts. normalizeGuards() moves a bad number into range
// without a word, so the merchant is told first. → error text, or null
export function guardsFormError(input = {}) {
  const ok = (v, max) => /^\d+$/.test(String(v ?? "").trim()) && Number(v) >= 1 && Number(v) <= max;
  if (!ok(input.maxZeroPerBatch, 10000)) return "Enter a whole number from 1 to 10,000 for how many variants may drop to 0 at once.";
  if (!ok(input.maxUnitChange, 1000000)) return "Enter a whole number from 1 to 1,000,000 for the biggest single stock change.";
  return null;
}

// Pick the target variant for a source item: SKU first, then barcode.
// candidatesBySku / candidatesByBarcode: arrays of target variants found.
// sourceSkuCount / sourceBarcodeCount: variants of the source store carrying
// it. When it isn't on exactly one variant on both sides, only isCounterpart
// (same product handle, same options) can tell which one is meant: otherwise
// two source variants would write their stock to one variant here in turn.
// → { match } | { skip: reason, ambiguous?: true, code? }
export function pickTargetVariant({
  sku, barcode, candidatesBySku = [], candidatesByBarcode = [],
  sourceSkuCount = 1, sourceBarcodeCount = 1, isCounterpart = () => false,
}) {
  const s = String(sku || "").trim();
  const b = String(barcode || "").trim();
  const pick = (code, exact, onSource) => {
    if (!exact.length) return null;
    if (exact.length === 1 && onSource <= 1) return { match: exact[0] };
    const own = exact.filter(isCounterpart);
    if (own.length === 1) return { match: own[0] };
    const where = exact.length > 1 ? `${exact.length} variants on this store` : `${onSource} variants on the source store`;
    return { skip: `${code} is on ${where}`, ambiguous: true, code };
  };
  const hit =
    (s && pick(`SKU ${s}`, candidatesBySku.filter((v) => String(v.sku || "").trim() === s), sourceSkuCount)) ||
    (b && pick(`barcode ${b}`, candidatesByBarcode.filter((v) => String(v.barcode || "").trim() === b), sourceBarcodeCount));
  if (hit) return hit;
  if (!s && !b) return { skip: "no SKU or barcode to match by" };
  return { skip: "no variant with this SKU or barcode on this store" };
}

// items: [{
//   label,
//   sourceLevels: [{ locationId, available }] | null   (null = source errored)
//   target: { inventoryItemId, levels: { [locationId]: quantity } } | null
//   skip?: reason                                      (already decided)
//   approved?: true      the merchant said this change is right (one time)
// }]
// guards.approvedZeros: how many approved ones may drop to 0 (what the
// merchant was shown and confirmed), not what was merely in the queue
// locationMap: { [sourceLocationId]: targetLocationId | "" }
// → { writes: [{ inventoryItemId, locationId, quantity, from, label }],
//     skipped: [{ label, reason }], unchanged, pause: reason | null,
//     approvalUsedUp?: true }
export const dropsToZero = (w) => (w.from ?? 0) > 0 && w.quantity === 0;

export function planInventoryWrites(items, locationMap, guards = DEFAULT_GUARDS) {
  const g = normalizeGuards(guards);
  const writes = [];
  const skipped = [];
  let unchanged = 0;
  let zeroing = 0;
  let pause = null;
  let approvalUsedUp = false;
  let approvedZeroing = 0;

  for (const item of items) {
    const label = item.label || "variant";
    if (item.skip) {
      skipped.push({ label, reason: item.skip });
      continue;
    }
    if (!Array.isArray(item.sourceLevels)) {
      skipped.push({ label, reason: "the source store didn't answer — nothing written" });
      continue;
    }
    if (!item.target?.inventoryItemId) {
      skipped.push({ label, reason: "not on this store" });
      continue;
    }

    // Sum source levels per mapped target location.
    const desired = new Map();
    let bad = false;
    for (const lvl of item.sourceLevels) {
      const to = locationMap?.[lvl.locationId];
      if (!to) continue; // location not synced
      if (lvl.available == null || !Number.isFinite(Number(lvl.available))) {
        bad = true;
        break;
      }
      desired.set(to, (desired.get(to) || 0) + Number(lvl.available));
    }
    if (bad) {
      skipped.push({ label, reason: "the source store returned no quantity — nothing written" });
      continue;
    }
    if (!desired.size) {
      skipped.push({ label, reason: "none of its source locations are mapped" });
      continue;
    }

    for (const [locationId, rawQty] of desired) {
      const quantity = Math.max(0, Math.trunc(rawQty));
      const fromRaw = item.target.levels?.[locationId];
      const from = Number.isFinite(Number(fromRaw)) ? Number(fromRaw) : null;
      if (from === quantity) {
        unchanged++;
        continue;
      }
      const change = Math.abs(quantity - (from ?? 0));
      if (change > g.maxUnitChange && !pause && !item.approved) {
        pause = `${label} would change by ${change} units (your limit is ${g.maxUnitChange})`;
      }
      const write = { inventoryItemId: item.target.inventoryItemId, locationId, quantity, from, label };
      if (dropsToZero(write)) item.approved ? approvedZeroing++ : zeroing++;
      writes.push(write);
    }
  }

  if (!pause && zeroing > g.maxZeroPerBatch) {
    pause = `${zeroing} variants would drop to 0 at once (your limit is ${g.maxZeroPerBatch})`;
  }
  const confirmed = Number(guards?.approvedZeros) || 0;
  if (!pause && approvedZeroing > confirmed) {
    pause = tooManyZeros(approvedZeroing, confirmed);
    approvalUsedUp = true;
  }
  if (pause) return { writes: [], skipped, unchanged, pause, approvalUsedUp, blocked: writes.length };
  return { writes, skipped, unchanged, pause: null, blocked: 0 };
}

export const tooManyZeros = (n, confirmed) =>
  `${n} variants would drop to 0 now, more than the ${confirmed} left of the number you confirmed. Check the source store, then confirm again`;

// Default location mapping: same name, else a single target location takes
// everything. → { [sourceLocationId]: targetLocationId | "" }
export function defaultLocationMap(sourceLocations, targetLocations) {
  const byName = new Map(targetLocations.map((l) => [String(l.name).trim().toLowerCase(), l.id]));
  const single = targetLocations.length === 1 ? targetLocations[0].id : "";
  const map = {};
  for (const s of sourceLocations) {
    map[s.id] = byName.get(String(s.name).trim().toLowerCase()) || single || "";
  }
  return map;
}

// Keep only mappings that point at real locations on both sides.
export function cleanLocationMap(map, sourceLocations, targetLocations) {
  const src = new Set(sourceLocations.map((l) => l.id));
  const tgt = new Set(targetLocations.map((l) => l.id));
  const out = {};
  for (const [s, t] of Object.entries(map || {})) {
    if (src.has(s)) out[s] = tgt.has(t) ? t : "";
  }
  return out;
}

// How often a stock change is tried before it is given up (and shown in the
// activity list). A store that doesn't answer gets more than a day; a write
// Shopify refuses each time won't start to work by itself.
export const MAX_TRIES = { temporary: 30, refused: 5 };

// Claimed live-stock queue rows to put back (same item, same queue time) when
// they can't be written now. With `now`, as one more failed try: it waits 2,
// 4, 8 … minutes, at most an hour.
export function requeueRows(rows, now = null) {
  return (rows || [])
    .filter((r) => r?.ownerShop && r.sourceShop && r.inventoryItemId != null)
    .map((r) => ({
      ownerShop: r.ownerShop,
      sourceShop: r.sourceShop,
      inventoryItemId: String(r.inventoryItemId),
      ...(r.createdAt ? { createdAt: r.createdAt } : {}),
      ...(now
        ? {
            attempts: (r.attempts || 0) + 1,
            notBefore: new Date(now.getTime() + Math.min(2 ** ((r.attempts || 0) + 1), 60) * 60000),
          }
        : r.attempts
          ? { attempts: r.attempts }
          : {}),
    }));
}
