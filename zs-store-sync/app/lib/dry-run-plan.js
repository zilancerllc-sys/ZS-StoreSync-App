// app/lib/dry-run-plan.js
// Dry run: items reported "Would create" earlier in the run count as here
// for later steps' checks (a discount on a collection the run would create).
// Only names are kept; the placeholder id is never sent anywhere (a dry run
// writes nothing). Outside a dry run both calls do nothing.
// → { planned(kind, key), placeholder(kind, key) → "dry-run:<kind>:<key>" | null }
export function makeDryRunPlan(dryRun) {
  const byKind = new Map();
  return {
    planned(kind, key) {
      if (!dryRun || !key) return;
      if (!byKind.has(kind)) byKind.set(kind, new Set());
      byKind.get(kind).add(String(key));
    },
    placeholder(kind, key) {
      return dryRun && key && byKind.get(kind)?.has(String(key)) ? `dry-run:${kind}:${key}` : null;
    },
  };
}
