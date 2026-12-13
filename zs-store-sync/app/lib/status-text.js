// Status lines the background workers store in the database in English
// (SyncSchedule.lastError, LiveInventorySync.pauseReason / lastSummary) and
// also send by email. Most are fixed strings and go straight through t(); the
// ones with numbers or names in them are split here into a translation key
// plus values, so the page can render t(key, vars). Client-safe and pure.
//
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
];

// → { key, vars, translate } — key is the text itself when nothing matches.
export function splitStatusText(text) {
  const s = String(text ?? "");
  for (const p of PATTERNS) {
    const m = s.match(p.re);
    if (m) return { key: p.key, vars: p.vars(m), translate: p.translate || [] };
  }
  return { key: s, vars: null, translate: [] };
}

// Render a stored status line with the page's t().
export function tStatus(t, text) {
  if (!text) return "";
  const { key, vars, translate } = splitStatusText(text);
  if (!vars) return t(key);
  const v = { ...vars };
  for (const k of translate) v[k] = t(v[k]);
  return t(key, v);
}
