import { unauthenticated } from "../shopify.server";
import { authenticateWebhook } from "../lib/webhook-auth.server";
import { setPlan, freezePlan, schedulePlanChange } from "../credits.server";
import db from "../db.server";
import { isAffiliateEnabled, syncAffiliate } from "../lib/affiliate.server";
import {
  planFromSubscriptionName,
  reconcileSubscriptionEvent,
  legacyActiveDecision,
} from "../lib/plan-state.js";

const Q_ACTIVE_SUBSCRIPTIONS = `#graphql
  query ActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions { id name status currentPeriodEnd }
    }
  }`;

// The shop's real active subscriptions, or null when they can't be read
// (token gone after an uninstall, network). Null = trust the event alone.
async function readActiveSubscriptions(shop) {
  try {
    const { admin } = await unauthenticated.admin(shop);
    const res = await admin.graphql(Q_ACTIVE_SUBSCRIPTIONS);
    const json = await res.json();
    const list = json?.data?.currentAppInstallation?.activeSubscriptions;
    return Array.isArray(list) ? list : null;
  } catch (err) {
    console.error("[billing] active subscription lookup failed:", err?.message || err);
    return null;
  }
}

export const action = async ({ request }) => {
  // The CANCELLED event for an uninstall arrives after the token is gone;
  // authenticate.webhook alone answered those with a 500 on every retry.
  const { shop, payload } = await authenticateWebhook(request);

  // Affiliate commissions follow the real subscription state. Fire-and-forget.
  if (isAffiliateEnabled()) {
    unauthenticated
      .admin(shop)
      .then(({ admin }) => syncAffiliate({ admin, shop, force: true }))
      .catch((err) => console.error("[affiliate] webhook sync skipped:", err?.message));
  }

  const sub = payload?.app_subscription;
  const status = sub?.status;
  const fromName = planFromSubscriptionName(sub?.name);
  const plan = fromName?.plan;
  const interval = fromName?.interval || "monthly";
  const gid = String(sub?.admin_graphql_api_id || "");

  console.log("APP_SUBSCRIPTIONS_UPDATE:", {
    shop,
    status,
    name: sub?.name,
    plan,
  });

  if (status === "FROZEN") {
    // Shopify couldn't collect payment. Free features until the subscription
    // is ACTIVE again (that event runs setPlan, which restores status
    // "active"). Only for the subscription we actually track.
    const rec = await db.subscription.findUnique({ where: { shop } });
    if (rec && !(rec.shopifyChargeId && gid && rec.shopifyChargeId !== gid)) {
      // Events arrive out of order and are retried late: a FROZEN that lands
      // after the merchant already paid (subscription ACTIVE again) must not
      // freeze. Freeze when the lookup confirms it, or can't be made.
      const active = await readActiveSubscriptions(shop);
      const live = (active || []).find((s) => String(s?.id) === gid);
      if (live && String(live.status || "").toUpperCase() === "ACTIVE") {
        console.log("[billing] FROZEN event ignored, subscription is active:", { shop });
        return new Response(null, { status: 200 });
      }
      await freezePlan(shop);
    }
    return new Response(null, { status: 200 });
  }

  const isEnd = ["CANCELLED", "EXPIRED", "DECLINED"].includes(status);
  // Unknown names must NOT change an active subscriber's plan.
  if (!(status === "ACTIVE" && plan) && !isEnd) {
    return new Response(null, { status: 200 });
  }

  // Shopify sends a replacement's CANCELLED (old) and ACTIVE (new) in any
  // order and retries late, so decide against the shop's real subscriptions
  // instead of trusting the event order.
  const [active, rec] = await Promise.all([
    readActiveSubscriptions(shop),
    db.subscription.findUnique({ where: { shop } }),
  ]);
  const d = reconcileSubscriptionEvent({ status, gid, name: sub?.name, active, rec });

  if (d.action === "ignore") {
    console.log("[billing] subscription event ignored:", { shop, status, reason: d.reason });
    return new Response(null, { status: 200 });
  }

  if (d.action === "schedule") {
    // Approved deferred replacement: the current subscription stays in effect
    // until its period ends. Record it so the Plans page shows the change.
    if (rec && rec.pendingPlan !== d.plan) {
      await schedulePlanChange(shop, d.plan, d.effectiveAt || undefined);
    }
    console.log("[billing] deferred subscription scheduled:", { shop, plan: d.plan });
    return new Response(null, { status: 200 });
  }

  if (d.action === "set") {
    await setPlan(shop, d.plan, d.gid, {
      interval: d.interval,
      lockedUntil:
        d.lockedUntil ||
        (d.gid === gid ? sub?.current_period_end : undefined) ||
        undefined,
    });
    return new Response(null, { status: 200 });
  }

  // "legacy": the subscription list couldn't be read (active === null), or (for an end event)
  // none of our plans is still active — the event-only logic below.
  if (status === "ACTIVE") {
    // Lookup failed while the shop is still installed: a transient error, and
    // the event alone can't tell a deferred downgrade or a stale retry from a
    // real change. Answer 503 so Shopify retries (same as end events below).
    if (active === null) {
      // A DB error here throws (500) and Shopify retries.
      const installed = await db.session.findFirst({
        where: { shop, isOnline: false },
        select: { id: true },
      });
      if (legacyActiveDecision({ installed: !!installed }) === "retry") {
        console.warn("[billing] ACTIVE event deferred, subscription lookup failed:", { shop });
        return new Response(null, { status: 503 });
      }
    }
    // Also applies deferred (APPLY_ON_NEXT_BILLING_CYCLE) downgrades when
    // they activate: setPlan clears any pendingPlan.
    await setPlan(shop, plan, gid, {
      interval,
      // Shopify includes the current period end on this payload when
      // available; setPlan computes it from the interval otherwise.
      lockedUntil: sub?.current_period_end || undefined,
    });
    return new Response(null, { status: 200 });
  }

  // Ignore cancellations of subscriptions we no longer track — e.g. the OLD
  // subscription being cancelled as part of an upgrade/replacement. Without
  // this, that late CANCELLED event would wipe the freshly upgraded plan.
  if (rec?.shopifyChargeId && gid && rec.shopifyChargeId !== gid) {
    return new Response(null, { status: 200 });
  }

  // A merchant-scheduled downgrade cancels the subscription up front but
  // keeps the paid plan until the committed period ends (applied lazily by
  // getUsage). Don't cut it short here.
  if (
    rec?.pendingPlan &&
    rec?.lockedUntil &&
    new Date() < new Date(rec.lockedUntil)
  ) {
    return new Response(null, { status: 200 });
  }

  // The subscription list couldn't be read, yet the shop is still installed
  // (it has an offline session): a transient failure, so we can't tell
  // whether another subscription of ours (e.g. the one a scheduled downgrade
  // switched to) is still paying. Answer 503 so Shopify retries rather than
  // dropping a paying store to Free. After an uninstall the sessions are gone
  // (app/uninstalled deletes them), so the retry goes through below.
  if (active === null) {
    // A DB error here throws (500) and Shopify retries — never a silent Free.
    const installed = await db.session.findFirst({
      where: { shop, isOnline: false },
      select: { id: true },
    });
    if (installed) {
      console.warn("[billing] end event deferred, subscription lookup failed:", { shop, status });
      return new Response(null, { status: 503 });
    }
  }

  // Genuine end of subscription (declined payment, uninstall, expiry) —
  // drop back to free.
  await setPlan(shop, "free", null);
  return new Response(null, { status: 200 });
};
