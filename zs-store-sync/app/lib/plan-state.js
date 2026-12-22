// Pure plan-state helpers shared by credits.server.js, the subscription
// webhook and the owner/setup read-outs. No database or Shopify calls here, so
// the decisions are unit-tested (tests/billing-audit.test.mjs).

// The subscription "name" Shopify stores is the PLAN KEY passed to
// billing.request (e.g. "starter", "starter_annual") — not the display name
// from lineItems. Map every key, monthly and annual, to its base plan.
export const NAME_TO_PLAN = {
  starter: "starter",
  starter_annual: "starter",
  growth: "growth",
  growth_annual: "growth",
  pro: "pro",
  pro_annual: "pro",
};

// { plan, interval } for one of our subscription names, or null.
export function planFromSubscriptionName(name) {
  const key = String(name || "").toLowerCase().trim();
  const plan = NAME_TO_PLAN[key];
  if (!plan) return null;
  return { plan, interval: key.endsWith("_annual") ? "annual" : "monthly" };
}

// The plan a Subscription row is really on right now — the same answer
// getUsage() gives, without writing anything:
//   complimentary store → pro
//   frozen subscription → free (Shopify couldn't collect payment)
//   scheduled change whose period has ended → the scheduled plan
//   otherwise → the stored plan
export function effectivePlan(sub, { now = Date.now(), comp = false } = {}) {
  if (comp) return "pro";
  if (!sub) return "free";
  if (sub.status === "frozen") return "free";
  if (
    sub.pendingPlan &&
    sub.lockedUntil &&
    new Date(now).getTime() >= new Date(sub.lockedUntil).getTime()
  ) {
    return sub.pendingPlan;
  }
  return sub.plan || "free";
}

// What to do with one APP_SUBSCRIPTIONS_UPDATE event, checked against the
// shop's real active subscriptions (Shopify sends replacement events in any
// order, and retries late).
//   status  payload status (ACTIVE, CANCELLED, …)
//   gid     payload admin_graphql_api_id
//   name    payload name (plan key)
//   active  currentAppInstallation.activeSubscriptions, or null when the
//           lookup failed (token gone after an uninstall, network) — then the
//           caller keeps the old event-only behaviour
//   rec     the stored Subscription row (or null)
//   now     current time in ms (scheduled-change check; tests pass it)
// Returns { action: "set", plan, interval, gid, lockedUntil }
//       | { action: "schedule", plan, effectiveAt }   (deferred replacement)
//       | { action: "ignore", reason }
//       | { action: "legacy" }   (caller runs the event-only logic)
export function reconcileSubscriptionEvent({ status, gid, name, active, rec, now = Date.now() }) {
  const ours = (s) =>
    s && String(s.status || "").toUpperCase() === "ACTIVE" && planFromSubscriptionName(s.name);

  if (status === "ACTIVE") {
    const fromName = planFromSubscriptionName(name);
    if (!fromName) return { action: "ignore", reason: "not one of our plans" };
    if (!Array.isArray(active)) return { action: "legacy" };
    const live = active.find((s) => String(s?.id) === String(gid));
    if (!live) {
      // A late or retried ACTIVE for a subscription that has since been
      // replaced or cancelled must not overwrite the current plan.
      return { action: "ignore", reason: "subscription is no longer active" };
    }
    const p = planFromSubscriptionName(live.name) || fromName;
    // The subscription we track is still live next to this one: this one is a
    // deferred replacement, so record it as the scheduled change instead of
    // switching plans now (the CANCELLED event of the current subscription,
    // or getUsage at lockedUntil, applies it when it takes over).
    const current = otherLiveSubscription(live.id, active);
    if (current && rec?.shopifyChargeId && rec.shopifyChargeId === String(current.id)) {
      return {
        action: "schedule",
        plan: p.plan,
        effectiveAt: current.currentPeriodEnd || null,
      };
    }
    // A repeat ACTIVE for the subscription we already track must not wipe a
    // scheduled downgrade (setPlan clears pendingPlan).
    if (
      rec?.pendingPlan &&
      rec.shopifyChargeId === String(live.id) &&
      rec.plan === p.plan &&
      rec.status !== "frozen"
    ) {
      return { action: "ignore", reason: "already on this subscription" };
    }
    return {
      action: "set",
      plan: p.plan,
      interval: p.interval,
      gid: String(live.id),
      lockedUntil: live.currentPeriodEnd || null,
    };
  }

  if (["CANCELLED", "EXPIRED", "DECLINED"].includes(status)) {
    if (!Array.isArray(active)) return { action: "legacy" };
    const others = active.filter((s) => ours(s) && String(s.id) !== String(gid));
    // A deferred replacement (the scheduled downgrade) is listed ACTIVE next
    // to the current subscription before it takes effect. While its period
    // has not started it must not be taken as "the plan now": prefer the
    // subscription we track, then any other that is not the scheduled plan.
    // The deferred one only counts once the subscription we track has ended
    // (that is the scheduled change taking over).
    const lockedFuture =
      !!rec?.pendingPlan &&
      !!rec?.lockedUntil &&
      new Date(now).getTime() < new Date(rec.lockedUntil).getTime();
    const isDeferred = (s) =>
      lockedFuture && planFromSubscriptionName(s.name)?.plan === rec.pendingPlan;
    const tracked = rec?.shopifyChargeId
      ? others.find((s) => String(s.id) === String(rec.shopifyChargeId))
      : null;
    const trackedEnded = !rec?.shopifyChargeId || String(rec.shopifyChargeId) === String(gid);
    const still =
      tracked ||
      others.find((s) => !isDeferred(s)) ||
      (trackedEnded ? others[0] : null) ||
      null;
    if (!still) {
      if (others.length) {
        return { action: "ignore", reason: "only the scheduled replacement is active" };
      }
      return { action: "legacy" };
    }
    const p = planFromSubscriptionName(still.name);
    // Already recorded exactly this subscription: nothing to change (and
    // setPlan would wipe a scheduled change that is still valid).
    if (
      rec &&
      rec.shopifyChargeId === String(still.id) &&
      rec.plan === p.plan &&
      rec.status !== "frozen"
    ) {
      return { action: "ignore", reason: "already on the active subscription" };
    }
    return {
      action: "set",
      plan: p.plan,
      interval: p.interval,
      gid: String(still.id),
      lockedUntil: still.currentPeriodEnd || null,
    };
  }

  return { action: "legacy" };
}

// Another of our ACTIVE subscriptions besides `gid`, or null. While one is
// listed, a newly approved subscription of ours is a deferred replacement
// (APPLY_ON_NEXT_BILLING_CYCLE, or Shopify's STANDARD deferral) that is not in
// effect yet: Shopify cancels the current one when the new one takes over.
// (ACCEPTED is deprecated in 2026-10, so an approved deferred subscription
// can already read ACTIVE.)
export function otherLiveSubscription(gid, active) {
  if (!Array.isArray(active)) return null;
  return (
    active.find(
      (s) =>
        s &&
        String(s.status || "").toUpperCase() === "ACTIVE" &&
        planFromSubscriptionName(s.name) &&
        String(s.id) !== String(gid),
    ) || null
  );
}

// Statuses of an approved, not-yet-current subscription the plan return URL
// may see. Terminal ones (CANCELLED, DECLINED, EXPIRED) and FROZEN never
// schedule a change.
export const SCHEDULABLE_STATUSES = ["ACCEPTED", "ACTIVE", "PENDING"];

// Whole days (rounded up) from now until `until`, for a resubscribe trial
// that covers what the merchant already paid for. 0 when nothing is left.
export function trialDaysUntil(until, now = Date.now()) {
  if (!until) return 0;
  const ms = new Date(until).getTime() - new Date(now).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.ceil(ms / (24 * 60 * 60 * 1000));
}

// Replacement behavior for a plan change billed now. Upgrades must take effect
// at once: without an explicit value Shopify uses STANDARD, which defers an
// annual → monthly replacement (e.g. Starter annual → Growth monthly) to the
// end of the annual term. Other immediate changes keep Shopify's default.
export function upgradeReplacementBehavior(isUpgradeChange) {
  return isUpgradeChange ? "APPLY_IMMEDIATELY" : undefined;
}

// ACTIVE event whose subscription list couldn't be read. While the shop is
// still installed (offline session exists) the lookup failure is transient:
// answer "retry" (503) so Shopify resends it, instead of trusting the event
// alone (it may be a deferred downgrade or a stale retry). Without a session
// there is nothing to retry with, so apply the event as before.
export function legacyActiveDecision({ installed }) {
  return installed ? "retry" : "set";
}
