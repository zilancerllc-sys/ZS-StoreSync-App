import { unauthenticated } from "../shopify.server";
import { authenticateWebhook } from "../lib/webhook-auth.server";
import { setPlan, freezePlan } from "../credits.server";
import db from "../db.server";
import { keepPlanOnSubscriptionEnd } from "../lib/plan-features.js";
import { isAffiliateEnabled, syncAffiliate } from "../lib/affiliate.server";

// The subscription "name" Shopify stores is the PLAN KEY passed to
// billing.request (e.g. "starter", "starter_annual") — not the display name
// from lineItems. Map every key, monthly and annual, to its base plan.
const NAME_TO_PLAN = {
  starter: "starter",
  starter_annual: "starter",
  growth: "growth",
  growth_annual: "growth",
  pro: "pro",
  pro_annual: "pro",
};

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
  const nameKey = (sub?.name || "").toLowerCase().trim();
  const plan = NAME_TO_PLAN[nameKey];
  const interval = nameKey.endsWith("_annual") ? "annual" : "monthly";

  console.log("APP_SUBSCRIPTIONS_UPDATE:", {
    shop,
    status,
    name: sub?.name,
    plan,
  });

  if (status === "ACTIVE") {
    // Unknown names must NOT downgrade an active subscriber — only set the
    // plan when the name maps to one of ours. This also applies deferred
    // (APPLY_ON_NEXT_BILLING_CYCLE) downgrades when they activate: setPlan
    // clears any pendingPlan.
    if (plan) {
      await setPlan(shop, plan, String(sub?.admin_graphql_api_id || ""), {
        interval,
        // Shopify includes the current period end on this payload when
        // available; setPlan computes it from the interval otherwise.
        lockedUntil: sub?.current_period_end || undefined,
      });
    }
  } else if (status === "FROZEN") {
    // Shopify couldn't collect payment. Free features until the subscription
    // is ACTIVE again (that event runs setPlan above, which restores
    // status "active"). Only for the subscription we actually track.
    const gid = String(sub?.admin_graphql_api_id || "");
    const rec = await db.subscription.findUnique({ where: { shop } });
    if (rec && !(rec.shopifyChargeId && gid && rec.shopifyChargeId !== gid)) {
      await freezePlan(shop);
    }
  } else if (["CANCELLED", "EXPIRED", "DECLINED"].includes(status)) {
    const gid = String(sub?.admin_graphql_api_id || "");
    const rec = await db.subscription.findUnique({ where: { shop } });

    // Ignore cancellations of subscriptions we no longer track — e.g. the OLD
    // subscription being cancelled as part of an upgrade/replacement. Without
    // this, that late CANCELLED event would wipe the freshly upgraded plan.
    if (rec?.shopifyChargeId && gid && rec.shopifyChargeId !== gid) {
      return new Response(null, { status: 200 });
    }

    // A merchant-scheduled downgrade cancels the subscription up front but
    // keeps the paid plan until the committed period ends (applied lazily by
    // getUsage). Don't cut it short here.
    // A lower paid plan scheduled: the old charge is cancelled when its
    // replacement activates, and that ACTIVE event sets the new plan.
    if (keepPlanOnSubscriptionEnd(status, rec)) {
      return new Response(null, { status: 200 });
    }

    // Genuine end of subscription (declined payment, uninstall, expiry) —
    // drop back to free.
    await setPlan(shop, "free", null);
  }

  return new Response(null, { status: 200 });
};
