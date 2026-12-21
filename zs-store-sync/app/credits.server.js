import db from "./db.server";
import { paidFeaturesToTurnOff } from "./lib/plan-features.js";
import { effectivePlan } from "./lib/plan-state.js";

// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — Per-type plan limits, overage & usage tracking
//
//  Each data type (products, collections, …) has its OWN monthly limit.
//  Free & Starter are HARD limits; Pro allows overage billed per item.
// ═════════════════════════════════════════════════════════════════════════════

// ─── Per-type limits per plan (0 = not available) ────────────────────────────
export const PLAN_LIMITS = {
  free: {
    products: 30,
    collections: 10,
    pages: 20,
    discounts: 5,
    files: 50,
    menus: 3,
    redirects: 100,
    metaobjects: 20,
    blogPosts: 20,
    metafields: 1000,
    orders: 5,
    customers: 5,
    inventory: 50,
    translations: 50,
    giftCards: 5,
    policies: 10,
    theme: 0,
    locations: 2,
    shipping: 1,
    markets: 0,
    b2b: 0,
    sellingPlans: 0,
  },
  starter: {
    products: 500,
    collections: 50,
    pages: 50,
    discounts: 100,
    files: 5000,
    menus: 50,
    redirects: 10000,
    metaobjects: 100,
    blogPosts: 200,
    metafields: 50000,
    orders: 200,
    customers: 500,
    inventory: 2000,
    translations: 1000,
    giftCards: 200,
    policies: 10,
    theme: 0,
    locations: 5,
    shipping: 10,
    markets: 3,
    b2b: 0,
    sellingPlans: 10,
  },
  growth: {
    products: 1500,
    collections: 500,
    pages: 200,
    discounts: 400,
    files: 20000,
    menus: 300,
    redirects: 50000,
    metaobjects: 250,
    blogPosts: 500,
    metafields: 75000,
    orders: 500,
    customers: 1000,
    inventory: 6000,
    translations: 3000,
    giftCards: 1000,
    policies: 10,
    theme: 5,
    locations: 20,
    shipping: 50,
    markets: 10,
    b2b: 100,
    sellingPlans: 50,
  },
  pro: {
    products: 3000,
    collections: 2000,
    pages: 500,
    discounts: 1000,
    files: 50000,
    menus: 1000,
    redirects: 100000,
    metaobjects: 500,
    blogPosts: 1000,
    metafields: 100000,
    orders: 1000,
    customers: 1000,
    inventory: 15000,
    translations: 6000,
    giftCards: 5000,
    policies: 10,
    theme: 20,
    locations: 50,
    shipping: 200,
    markets: 50,
    b2b: 1000,
    sellingPlans: 200,
  },
};

// ─── Overage rate per item over limit ─────────────────────────────────────────
// Kept for future per-item billing; no plan currently allows overage (all
// tiers use hard limits, matching the published pricing).
export const OVERAGE_RATE = {
  products: 0.02,
  collections: 0.05,
  pages: 0.05,
  discounts: 0.05,
  files: 0.02,
  menus: 0.05,
  redirects: 0.02,
  metaobjects: 0.05,
  blogPosts: 0.05,
  metafields: 0.02,
  orders: 0.5,
  customers: 0.5,
  inventory: 0.02,
  translations: 0.02,
  giftCards: 0.05,
  policies: 0,
  theme: 0,
  locations: 0,
  shipping: 0,
  markets: 0,
  b2b: 0,
  sellingPlans: 0,
};

// ─── Which plans allow overage (pay-per-item past the limit) ──────────────────
// Hard limits on every tier — no overage. (Empty = all limits are hard caps.)
export const OVERAGE_PLANS = [];

// ─── Monthly price shown in UI (Shopify Billing handles real charge) ──────────
export const PLAN_PRICE = {
  free: 0,
  starter: 12.99,
  growth: 24.99,
  pro: 39.99,
};

// ─── Annual price (billed once per year) ──────────────────────────────────────
export const PLAN_PRICE_ANNUAL = {
  free: 0,
  starter: 139.99,
  growth: 248.99,
  pro: 459.99,
};

// ─── % saved by paying annually vs 12× monthly (shown in UI) ──────────────────
export const PLAN_ANNUAL_SAVINGS = {
  starter: 10,
  growth: 17,
  pro: 4,
};

export const PLAN_LABEL = {
  free: "Free Plan",
  starter: "Starter Plan",
  growth: "Growth Plan",
  pro: "Pro Plan",
};

// All known data types (order matters for display)
export const ALL_DATA_TYPES = [
  "products", "collections", "pages", "discounts",
  "files", "menus", "redirects", "metaobjects",
  "blogPosts", "metafields", "orders", "customers",
  "inventory", "translations", "giftCards", "policies", "theme",
  "locations", "shipping", "markets", "b2b", "sellingPlans",
];

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

// ─── Parse usage JSON safely ──────────────────────────────────────────────────
function parseUsage(json) {
  try {
    return JSON.parse(json || "{}");
  } catch {
    return {};
  }
}

// ─── Allowed types for a plan (limit > 0) ─────────────────────────────────────
export function planAllowedTypes(plan) {
  const limits = PLAN_LIMITS[plan] || PLAN_LIMITS.free;
  return ALL_DATA_TYPES.filter((t) => limits[t] > 0);
}

// ─── Does this plan allow overage? ────────────────────────────────────────────
export function planAllowsOverage(plan) {
  return OVERAGE_PLANS.includes(plan);
}

// ─── Estimate overage cost for given overage counts ───────────────────────────
// overageByType: { products: 100, collections: 20, ... }
export function estimateOverageCost(overageByType) {
  let cost = 0;
  for (const [type, count] of Object.entries(overageByType || {})) {
    cost += (count || 0) * (OVERAGE_RATE[type] || 0);
  }
  return Math.round(cost * 100) / 100;
}

// ─── Complimentary Pro ─────────────────────────────────────────────────────────
// Stores the app owner runs on Pro without a Shopify charge (their own demo and
// company sites), named in COMP_PRO_SHOPS (comma-separated myshopify domains).
// Read here, never stored: no subscription row to drift, nothing billed.
function compShops() {
  // eslint-disable-next-line no-undef
  return (process.env.COMP_PRO_SHOPS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
export function isCompShop(shop) {
  return !!shop && compShops().includes(String(shop).toLowerCase());
}

// ─── Get (or lazily create) subscription, rolling window if due ───────────────
export async function getUsage(shop) {
  let sub = await db.subscription.findUnique({ where: { shop } });
  if (!sub) {
    // upsert, not create: two loaders (layout + child, or both machines) on a
    // first open race here, and shop is unique — create would throw P2002.
    sub = await db.subscription.upsert({
      where: { shop },
      update: {},
      create: { shop, plan: "free" },
    });
  }

  // apply a scheduled downgrade once the committed period has ended
  // (paid→paid downgrades are normally applied earlier by the ACTIVE webhook
  //  for the deferred subscription; this is the fallback plus the free path)
  if (
    sub.pendingPlan &&
    sub.lockedUntil &&
    Date.now() >= new Date(sub.lockedUntil).getTime()
  ) {
    // Conditional on the row we read: if a webhook set a new plan (or another
    // machine already applied the change) meanwhile, this matches nothing and
    // we re-read the truth instead of overwriting it.
    const applied = await db.subscription.updateMany({
      where: { shop, pendingPlan: sub.pendingPlan, lockedUntil: sub.lockedUntil },
      data: {
        plan: sub.pendingPlan,
        pendingPlan: null,
        lockedUntil: null,
        ...(sub.pendingPlan === "free" ? { shopifyChargeId: null } : {}),
      },
    });
    sub = (await db.subscription.findUnique({ where: { shop } })) || sub;
    if (applied.count === 1) await turnOffPaidFeatures(shop, sub.plan);
  }

  // roll the 30-day window if it has elapsed — conditional on the
  // periodStart we read, so two machines can't both reset it (the second
  // reset would wipe usage recorded after the first).
  const now = Date.now();
  if (now - new Date(sub.periodStart).getTime() >= PERIOD_MS) {
    await db.subscription.updateMany({
      where: { shop, periodStart: sub.periodStart },
      data: { monthlyUsed: 0, usageJson: "{}", periodStart: new Date() },
    });
    sub = (await db.subscription.findUnique({ where: { shop } })) || sub;
  }

  const usage = parseUsage(sub.usageJson);
  // A FROZEN subscription (Shopify could not collect payment) gets the free
  // features until Shopify reactivates it; the ACTIVE webhook sets "active".
  const frozen = sub.status === "frozen";
  const plan = effectivePlan(sub, { comp: isCompShop(shop) });
  const limits = PLAN_LIMITS[plan] || PLAN_LIMITS.free;

  // remaining per type
  const remaining = {};
  for (const t of ALL_DATA_TYPES) {
    remaining[t] = Math.max((limits[t] || 0) - (usage[t] || 0), 0);
  }

  return {
    plan,
    status: sub.status,
    frozen: frozen && !isCompShop(shop),
    usage,                         // { products: 10, collections: 5, ... }
    limits,                        // { products: 1000, collections: 500, ... }
    remaining,                     // { products: 990, ... }
    allowedTypes: planAllowedTypes(plan),
    allowsOverage: planAllowsOverage(plan),
    periodStart: sub.periodStart,
    interval: sub.interval,
    lockedUntil: sub.lockedUntil,
    pendingPlan: sub.pendingPlan,
  };
}

// ─── Schedule a downgrade for when the current period ends ────────────────────
// effectiveAt: the current period's end (from Shopify's currentPeriodEnd when
// available) — also refreshes lockedUntil so the switch happens on time even
// after auto-renewals moved the period forward.
export async function schedulePlanChange(shop, pendingPlan, effectiveAt = null) {
  return db.subscription.update({
    where: { shop },
    data: {
      pendingPlan,
      ...(effectiveAt ? { lockedUntil: new Date(effectiveAt) } : {}),
    },
  });
}

// ─── Record consumed items per type after a run ───────────────────────────────
// consumedByType: { products: 5, collections: 3, ... }
export async function consumeQuota(shop, consumedByType) {
  if (!consumedByType || typeof consumedByType !== "object") return;
  const add = {};
  let total = 0;
  for (const [type, count] of Object.entries(consumedByType)) {
    if (!count || count <= 0) continue;
    add[type] = (add[type] || 0) + count;
    total += count;
  }
  if (!total) return;

  // Read-modify-write of usageJson under a row lock: two runs finishing
  // together (on two machines) would otherwise each write their own total and
  // one run's items would drop out of the count.
  await db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT 1 FROM "Subscription" WHERE "shop" = ${shop} FOR UPDATE`;
    if (!locked?.length) return;
    const sub = await tx.subscription.findUnique({ where: { shop } });
    if (!sub) return;
    const usage = parseUsage(sub.usageJson);
    for (const [type, count] of Object.entries(add)) {
      usage[type] = (usage[type] || 0) + count;
    }
    await tx.subscription.update({
      where: { shop },
      data: {
        usageJson: JSON.stringify(usage),
        monthlyUsed: { increment: total },
      },
    });
  });
}

// ─── Remaining items for a specific type this period ──────────────────────────
export async function remainingForType(shop, type) {
  const u = await getUsage(shop);
  return u.remaining[type] ?? 0;
}

// ─── Check whether requested types are allowed on the shop's plan ─────────────
export async function filterAllowedTypes(shop, requestedTypes) {
  const u = await getUsage(shop);
  const allowed = requestedTypes.filter((t) => u.allowedTypes.includes(t));
  const blocked = requestedTypes.filter((t) => !u.allowedTypes.includes(t));
  return { allowed, blocked, plan: u.plan };
}

// ─── Set the plan (called from billing callback / webhook) ────────────────────
// opts.interval: "monthly" | "annual"
// opts.lockedUntil: Date when the current billing period ends (from Shopify's
//   currentPeriodEnd when available). Computed from the interval if omitted.
export async function setPlan(shop, plan, shopifyChargeId = null, opts = {}) {
  const interval = opts.interval === "annual" ? "annual" : "monthly";
  let lockedUntil = null;
  if (plan !== "free") {
    lockedUntil = opts.lockedUntil
      ? new Date(opts.lockedUntil)
      : new Date(
          Date.now() + (interval === "annual" ? 365 : 30) * 24 * 60 * 60 * 1000,
        );
  }
  // Any explicit plan set supersedes a scheduled change.
  const data = {
    plan,
    shopifyChargeId,
    status: "active",
    interval,
    lockedUntil,
    pendingPlan: null,
  };
  const row = await db.subscription.upsert({
    where: { shop },
    update: data,
    create: { shop, ...data },
  });
  await turnOffPaidFeatures(shop, plan);
  return row;
}

// ─── Shopify froze the subscription (unpaid bill) ─────────────────────────────
// Keeps the stored plan so an ACTIVE webhook can restore it, but getUsage
// treats the store as Free meanwhile, and the paid-only features go off.
export async function freezePlan(shop) {
  await db.subscription.updateMany({
    where: { shop },
    data: { status: "frozen" },
  });
  await turnOffPaidFeatures(shop, "free");
}

// ─── Switch off paid features the new plan doesn't include ────────────────────
// Called whenever the plan drops (setPlan, a scheduled downgrade applied by
// getUsage, a frozen subscription). Without it the Sync and Rules pages showed
// instant sync and live stock sync as ON after a downgrade, even though the
// background workers had stopped honouring them.
export async function turnOffPaidFeatures(shop, plan) {
  if (isCompShop(shop)) return;
  const off = paidFeaturesToTurnOff(plan);
  const ops = [];
  if (off.instantSync) {
    ops.push(
      db.storeConnection.updateMany({
        where: { ownerShop: shop, instantSync: true },
        data: { instantSync: false },
      }),
      db.pendingProductSync.deleteMany({ where: { ownerShop: shop } }),
    );
  }
  if (off.liveInventory) {
    ops.push(
      db.liveInventorySync.updateMany({
        where: { ownerShop: shop, enabled: true },
        data: {
          enabled: false,
          lastSummary: PLAN_TURNED_OFF_LIVE_SUMMARY,
        },
      }),
      db.pendingInventorySync.deleteMany({ where: { ownerShop: shop } }),
    );
  }
  if (!ops.length) return;
  try {
    await db.$transaction(ops);
  } catch (err) {
    console.error("[plan] turning off paid features failed:", err?.message || err);
  }
}

// Same text the live-stock worker writes when it finds the plan no longer
// includes the feature, so the Rules page shows one translated message.
export const PLAN_TURNED_OFF_LIVE_SUMMARY =
  "Turned off — live stock sync is on the Growth and Pro plans.";
