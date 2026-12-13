// app/lib/discount-context.js
// Pure rules for who a copied discount is for (migrator.server.js discounts):
//  - a discount the source limits to customers, segments or markets is limited
//    the same way here, or skipped with the reason — never opened to everyone;
//  - markets are matched by handle, then name (as the Markets step does);
//  - which already-existing discount may get the codes it lacks (top-up);
//  - subscription settings (one-time / subscription, billing cycles).

import { findExistingMarket } from "./markets-core.js";

const ALL = "DiscountBuyerSelectionAll";

// true when the source context limits who can use the discount. A missing
// context (not read) is not a limit; anything that isn't "all buyers" is.
export function isRestrictedContext(context) {
  const k = context?.__typename;
  return !!k && k !== ALL;
}

// Source DiscountMarkets.markets nodes [{ handle, name, primary }] against this
// store's markets [{ id, handle, name, primary }].
// → { selection: { markets: { add } }, warning } | { skip }
export function marketContextInput(sourceMarkets, targetMarkets, { more = false } = {}) {
  const list = sourceMarkets || [];
  if (more) return { skip: "limited to more than 250 markets — limit it by hand in Discounts" };
  if (!list.length) return { skip: "limited to markets that can't be read — recreate it by hand" };
  const ids = [];
  const missing = [];
  for (const m of list) {
    // the source's home market is this store's home market
    const t = m.primary ? (targetMarkets || []).find((x) => x.primary) : findExistingMarket(m, targetMarkets);
    if (t?.id) {
      if (!ids.includes(t.id)) ids.push(t.id);
    } else missing.push(m.name || m.handle || "?");
  }
  const names = missing.map((n) => `"${n}"`).join(", ");
  if (!ids.length) {
    return {
      skip: `limited to market(s) ${names}, which aren't on this store — copy Markets first, then run Discounts again`,
    };
  }
  return {
    selection: { markets: { add: ids } },
    warning: missing.length
      ? `limited to markets: ${ids.length} found by handle or name and included; not on this store: ${names}`
      : `limited to the same ${ids.length} market(s) on this store`,
  };
}

// Last check before a discount is created: a restricted source must never be
// sent as "all buyers" (or with no context, which also means everyone).
// → skip reason or null
export function contextGuard(sourceContext, inputContext) {
  if (!isRestrictedContext(sourceContext)) return null;
  if (!inputContext || inputContext.all || !Object.keys(inputContext).length) {
    return "limited to some buyers on the source store, and that limit couldn't be copied — recreate it by hand";
  }
  return null;
}

// A discount found on this store under one of the source's codes may get the
// codes it lacks only in a sync, and only when it is our copy: created by
// StoreSync for this store, or carrying the source's title. Anything else is
// someone else's discount that happens to share a code.
export function topUpAllowed({ mode, createdByUs = false, existingTitle, sourceTitle }) {
  if (mode !== "sync") return false;
  if (createdByUs) return true;
  const a = String(existingTitle ?? "").trim().toLowerCase();
  return !!a && a === String(sourceTitle ?? "").trim().toLowerCase();
}

// Codes are only paged (thousands of reads) when the copy may lack some: it
// holds fewer codes than the source can still redeem, or one of the source's
// newest usable codes (codes added on the source since the copy) isn't among
// the copy's newest codes (newCodesMissing). A copy with as many or more
// (codes used up on the source since it was made stay on the copy) and every
// newest code present is not paged again on every sync. An unknown target
// count is checked. missingNewest: newCodesMissing's result, or null when the
// newest codes weren't compared.
export function codesNeedChecking(targetCount, sourceUsableCount, missingNewest = null) {
  if (targetCount == null || !Number.isFinite(Number(targetCount))) return true;
  if (Number(targetCount) < Number(sourceUsableCount || 0)) return true;
  return Array.isArray(missingNewest) && missingNewest.length > 0;
}

// How many of the newest codes are compared (one page, newest first).
export const NEWEST_CODES = 250;

// The source's newest codes (nodes in Shopify's id order, oldest first, as
// readRedeemCodes returns them), each with whether it can still be redeemed.
// → [{ code, usable }]
export function newestSourceCodes(nodes, usageLimit, n = NEWEST_CODES) {
  const limit = usageLimit == null ? null : Number(usageLimit);
  return (nodes || [])
    .filter((x) => x?.code)
    .slice(-n)
    .map((x) => ({ code: String(x.code), usable: !(limit != null && (Number(x.asyncUsageCount) || 0) >= limit) }));
}

// The source's newest usable codes that aren't among the copy's newest codes
// (case-insensitive). Codes are added to the copy in the source's order, so a
// code added on the source since the last copy shows up here; used-up codes
// are never copied, so they don't count. → [code]
export function newCodesMissing(sourceNewest, targetNewestCodes) {
  const have = new Set((targetNewestCodes || []).map((c) => String(c).toLowerCase()));
  return (sourceNewest || []).filter((x) => x.usable && !have.has(String(x.code).toLowerCase())).map((x) => x.code);
}

// The source's codes to look up on this store before making a second copy:
// the one it will be made with, the source's first code, and a few more.
export function existingCodeCandidates(primary, firstCode, usable = [], extra = 3) {
  const out = [];
  const seen = new Set();
  for (const c of [primary, firstCode, ...usable.slice(0, extra + 1)]) {
    const k = String(c || "").toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

// customerGets subscription settings, copied as they are (only when read).
export function subscriptionGets(gets) {
  const out = {};
  if (typeof gets?.appliesOnSubscription === "boolean") out.appliesOnSubscription = gets.appliesOnSubscription;
  if (typeof gets?.appliesOnOneTimePurchase === "boolean") out.appliesOnOneTimePurchase = gets.appliesOnOneTimePurchase;
  return out;
}

// A store that refuses a discount's subscription settings gets it again
// without them only when that can't widen who it applies to:
//  - one that is for subscriptions only (appliesOnOneTimePurchase false) is
//    skipped — without the setting it would apply to one-time purchases too;
//  - first retry: without recurringCycleLimit only;
//  - then without the two booleans, when they are already Shopify's defaults
//    (one-time true, subscription false), so dropping them changes nothing;
//  - or, last, when it applies to both one-time purchases and subscriptions:
//    without them, so it applies to one-time purchases only (a store without
//    subscriptions has nothing else to apply it to) — narrower, never wider.
// → { skip: reason } | { inputs: [input, ...], warnings: [text, ...] }
//   (in order, warnings[i] goes with inputs[i]; may be empty)
export const SUB_WARN_CYCLE = "this store didn't accept its limit on recurring payments, so it applies to every recurring payment";
export const SUB_WARN_DEFAULTS =
  "this store didn't accept its subscription settings; they were Shopify's defaults (one-time purchases only), so it applies the same way";
export const SUB_WARN_ONE_TIME = "applies to one-time purchases only; this store has no subscriptions";

export function subscriptionRetryInputs(input) {
  const gets = input?.customerGets || {};
  const pick = (k) => (typeof gets[k] === "boolean" ? gets[k] : typeof input?.[k] === "boolean" ? input[k] : undefined);
  const oneTime = pick("appliesOnOneTimePurchase");
  const subscription = pick("appliesOnSubscription");
  if (oneTime === false) {
    return { skip: "it applies only to subscriptions and this store didn't accept its subscription settings — recreate it by hand" };
  }
  const inputs = [];
  const warnings = [];
  const hasCycle = (o) => o && "recurringCycleLimit" in o;
  if (hasCycle(input) || hasCycle(input?.customerGets)) {
    const out = { ...input };
    delete out.recurringCycleLimit;
    if (out.customerGets) {
      out.customerGets = { ...out.customerGets };
      delete out.customerGets.recurringCycleLimit;
    }
    inputs.push(out);
    warnings.push(SUB_WARN_CYCLE);
  }
  if ((oneTime !== undefined || subscription !== undefined) && subscription !== true) {
    const plain = withoutSubscriptionFields(input);
    if (plain) {
      inputs.push(plain);
      warnings.push(SUB_WARN_DEFAULTS);
    }
  } else if (oneTime === true && subscription === true) {
    const plain = withoutSubscriptionFields(input);
    if (plain) {
      inputs.push(plain);
      warnings.push(SUB_WARN_ONE_TIME);
    }
  }
  return { inputs, warnings };
}

// The same input without its subscription settings, or null when it has none.
export function withoutSubscriptionFields(input) {
  const keys = ["appliesOnSubscription", "appliesOnOneTimePurchase", "recurringCycleLimit"];
  const has = (o) => o && keys.some((k) => k in o);
  if (!has(input) && !has(input?.customerGets)) return null;
  const out = { ...input };
  for (const k of keys) delete out[k];
  if (out.customerGets) {
    out.customerGets = { ...out.customerGets };
    for (const k of keys) delete out.customerGets[k];
  }
  return out;
}

// The source's newest codes read straight from one page fetched with
// reverse: true (newest first), so codes added on the source are found even
// when the full code list was cut at its page cap. edges: the connection's
// edges [{ node: { code, asyncUsageCount } }]. → [{ code, usable }]
export function newestFromReversedPage(edges, usageLimit, n = NEWEST_CODES) {
  const nodes = (edges || []).map((e) => e?.node).filter((x) => x?.code).slice(0, n);
  return newestSourceCodes(nodes.reverse(), usageLimit, n);
}

// What happens to the segments made for a discount once its create step is
// over (migrator.server.js discounts):
//  - "none": the discount was made (the segments are in use) or none were made;
//  - "drop": the create was never sent, or Shopify answered and refused it, so
//    the discount surely doesn't exist and its segments are removed again;
//  - "keep": the create was sent but no answer came back (timeout, lost
//    connection, a retry loop that gave up): the discount may exist and use
//    them, so they stay (recorded for Undo, which keeps a segment still used).
export function segmentFate({ made, createSent, threw, segments }) {
  if (made || !segments) return "none";
  if (createSent && threw) return "keep";
  return "drop";
}
