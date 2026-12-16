// Which plans include which extra features. Client-safe (the Plans and Rules
// pages render it). Plan keys match credits.server.js: free, starter, growth, pro.
import { planAllowsSchedule } from "../schedule-config.js";

export const FEATURE_PLANS = {
  // % / fixed markup or markdown, rounding, compare-at, keep target prices
  priceRules: ["starter", "growth", "pro"],
  // snapshot overwritten items before a sync, one-click restore for 30 days
  backups: ["starter", "growth", "pro"],
  // stock changes on the source copied to this store within about a minute
  liveInventory: ["growth", "pro"],
};

export function planHas(plan, feature) {
  return (FEATURE_PLANS[feature] || []).includes(plan);
}

// Paid features that must be switched OFF when a store's plan drops to `plan`
// (downgrade, cancelled or frozen subscription). Instant sync follows the
// automatic-sync gate (any paid plan); live stock sync is Growth and Pro.
// Pure: credits.server.js turns the answer into database writes.
export function paidFeaturesToTurnOff(plan) {
  return {
    instantSync: !planAllowsSchedule(plan),
    liveInventory: !planHas(plan, "liveInventory"),
  };
}

// A subscription that ended (CANCELLED / EXPIRED / DECLINED webhook) for the
// subscription this shop still tracks: should the shop stay on its plan?
// - a scheduled downgrade still inside the paid period: yes (applied lazily)
// - CANCELLED with a lower PAID plan scheduled: yes — Shopify cancels the old
//   charge when the approved replacement takes over, and that ACTIVE event
//   sets the new plan (it may arrive after this one, past the period end)
// - anything else: no, back to free
export function keepPlanOnSubscriptionEnd(status, rec, now = new Date()) {
  if (!rec?.pendingPlan) return false;
  if (rec.lockedUntil && now < new Date(rec.lockedUntil)) return true;
  return status === "CANCELLED" && rec.pendingPlan !== "free";
}
