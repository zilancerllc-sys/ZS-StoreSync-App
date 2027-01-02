// Status lines the background workers store in the database in English
// (SyncSchedule.lastError, LiveInventorySync.pauseReason / lastSummary) and
// also send by email. Most are fixed strings and go straight through t(); the
// ones with numbers or names in them are split here into a translation key
// plus values, so the page can render t(key, vars). Client-safe and pure.
// What Shopify itself answers (an error message) stays as it came.
//
// `nested` lists the values that are a status line of their own (a reason).
// `translate` lists the values that are themselves English words (a plan or a
// cadence label) and should go through t() too.
const PATTERNS = [
  {
    re: /^Paused — the (\w+) plan does not include (.+) syncs\.$/,
    key: "Paused — the {plan} plan does not include {frequency} syncs.",
    vars: (m) => ({ plan: m[1][0].toUpperCase() + m[1].slice(1), frequency: m[2] }),
    translate: ["plan", "frequency"],
  },
  {
    re: /^(.+) would change by (\d+) units \(your limit is (\d+)\)$/,
    key: "{label} would change by {change} units (your limit is {limit})",
    vars: (m) => ({ label: m[1], change: m[2], limit: m[3] }),
  },
  {
    re: /^(\d+) variants would drop to 0 at once \(your limit is (\d+)\)$/,
    key: "{count} variants would drop to 0 at once (your limit is {limit})",
    vars: (m) => ({ count: m[1], limit: m[2] }),
  },
  {
    re: /^(\d+) updated · (\d+) already right · (\d+) skipped · (\d+) failed$/,
    key: "{updated} updated · {unchanged} already right · {skipped} skipped · {failed} failed",
    vars: (m) => ({ updated: m[1], unchanged: m[2], skipped: m[3], failed: m[4] }),
  },
  {
    re: /^(\d+) updated · (\d+) already right · (\d+) skipped$/,
    key: "{updated} updated · {unchanged} already right · {skipped} skipped",
    vars: (m) => ({ updated: m[1], unchanged: m[2], skipped: m[3] }),
  },
  {
    re: /^(\d+) variants would drop to 0 now, more than the (\d+) left of the number you confirmed\. Check the source store, then confirm again$/,
    key: "{count} variants would drop to 0 now, more than the {left} left of the number you confirmed. Check the source store, then confirm again",
    vars: (m) => ({ count: m[1], left: m[2] }),
  },
  // Live stock: a source store that is gone, and why a variant was left alone
  // (live-inventory.server.js, inventory-guards.js).
  {
    re: /^Can't reach the source store since (.+) UTC\. Stock changes are kept and copied once it answers\.$/,
    key: "Can't reach the source store since {date} UTC. Stock changes are kept and copied once it answers.",
    vars: (m) => ({ date: m[1] }),
  },
  {
    re: /^Gave up after (\d+) tries: ([\s\S]+)$/,
    key: "Gave up after {n} tries: {reason}",
    vars: (m) => ({ n: m[1], reason: m[2] }),
    nested: ["reason"],
  },
  {
    re: /^(\d+) change\(s\) not written$/,
    key: "{n} change(s) not written",
    vars: (m) => ({ n: m[1] }),
  },
  {
    re: /^((?:SKU|barcode) .+) and (\d+) more$/,
    key: "{codes} and {n} more",
    vars: (m) => ({ codes: m[1], n: m[2] }),
  },
  {
    re: /^(.+)\. Its stock isn't copied: give each variant its own SKU, or the product the same handle and options on both stores$/,
    key: "{reason}. Its stock isn't copied: give each variant its own SKU, or the product the same handle and options on both stores",
    vars: (m) => ({ reason: m[1] }),
    nested: ["reason"],
  },
  {
    re: /^((?:SKU|barcode) .+) is on (\d+) variants on this store$/,
    key: "{code} is on {n} variants on this store",
    vars: (m) => ({ code: m[1], n: m[2] }),
  },
  {
    re: /^((?:SKU|barcode) .+) is on (\d+) variants on the source store$/,
    key: "{code} is on {n} variants on the source store",
    vars: (m) => ({ code: m[1], n: m[2] }),
  },
  {
    re: /^couldn't read this store \(([\s\S]*)\)$/,
    key: "couldn't read this store ({error})",
    vars: (m) => ({ error: m[1] }),
    nested: ["error"],
  },
  {
    re: /^couldn't look up its SKU or barcode \(([\s\S]*)\)$/,
    key: "couldn't look up its SKU or barcode ({error})",
    vars: (m) => ({ error: m[1] }),
    nested: ["error"],
  },
];

// The fixed lines. Listed for the i18n extractor and the tests; they need no
// splitting.
export const STATUS_LINES = [
  "Paused by the safety check — nothing written.",
  "the source store didn't answer",
  "the source store didn't answer — nothing written",
  "the source store returned no quantity — nothing written",
  "not on the source store any more",
  "stock isn't tracked on the source store",
  "its stock wasn't returned",
  "not on this store",
  "none of its source locations are mapped",
  "no SKU or barcode to match by",
  "no variant with this SKU or barcode on this store",
  "too many similar variants to check",
  "variants could not be read",
  "stock levels could not be read in full",
  "it is a draft or archived on the source store, and an active product there has the same SKU or barcode",
  "not reached in this round",
  // a copy that could not go on after a restart (jobs.server.js)
  "This store pairing was removed while the run was interrupted.",
  "Your plan no longer includes these data types.",
  "on more than one variant each, so their stock isn't copied: give each variant its own SKU, or the product the same handle and options on both stores",
];

// → { key, vars, translate } — key is the text itself when nothing matches.
export function splitStatusText(text) {
  const s = String(text ?? "");
  for (const p of PATTERNS) {
    const m = s.match(p.re);
    if (m) return { key: p.key, vars: p.vars(m), translate: p.translate || [], ...(p.nested && { nested: p.nested }) };
  }
  return { key: s, vars: null, translate: [] };
}

// Render a stored status line with the page's t().
export function tStatus(t, text) {
  if (!text) return "";
  const { key, vars, translate, nested = [] } = splitStatusText(text);
  if (!vars) return t(key);
  const v = { ...vars };
  for (const k of translate) v[k] = t(v[k]);
  for (const k of nested) v[k] = tStatus(t, v[k]);
  return t(key, v);
}
