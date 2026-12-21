import { unauthenticated } from "../shopify.server";
import { authenticateWebhook } from "../lib/webhook-auth.server";
import { setPlan, freezePlan } from "../credits.server";
import db from "../db.server";
import { isAffiliateEnabled, syncAffiliate } from "../lib/affiliate.server";
import {
  planFromSubscriptionName,
  reconcileSubscriptionEvent,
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

  // "legacy": the subscription list couldn't be read, or (for an end event)
  // none of our plans is still active — the event-only logic below.
  if (status === "ACTIVE") {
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

  // Genuine end of subscription (declined payment, uninstall, expiry) —
  // drop back to free.
  await setPlan(shop, "free", null);
  return new Response(null, { status: 200 });
};
