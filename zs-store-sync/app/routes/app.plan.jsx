import { networkSafeAction } from "../network-safe.js";
import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  getUsage,
  setPlan,
  schedulePlanChange,
  PLAN_PRICE,
  PLAN_PRICE_ANNUAL,
  PLAN_ANNUAL_SAVINGS,
  PLAN_LIMITS,
} from "../credits.server";
import { brandStyles } from "./zs-styles.js";
import ConfirmPanel from "../components/ConfirmPanel";
import { useT } from "../i18n";
import { Lock, Undo, Zap, MessageCircle, Check } from "lucide-react";
import { planHas } from "../lib/plan-features.js";
import { billingIsTest } from "../lib/billing-test.js";
import { isDevelopmentStore } from "../lib/billing-store.server.js";
import {
  trialDaysUntil,
  otherLiveSubscription,
  SCHEDULABLE_STATUSES,
} from "../lib/plan-state.js";
import MigrationQuoteCard from "../components/MigrationQuoteCard";
import AffiliateReferralCard from "../components/AffiliateReferralCard";

const APP_HANDLE = "zs-storesync";

function basePlan(billingPlan) {
  return String(billingPlan || "").replace("_annual", "");
}

const BILLING_PLANS = [
  "starter",
  "starter_annual",
  "growth",
  "growth_annual",
  "pro",
  "pro_annual",
];

// Pre-format the lock date on the server (fixed locale/timezone) so SSR and
// client render identical text — same hydration concern as the Migrate page.
function fmtLockDate(d) {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(d));
}

async function loaderData(shop, extra = {}) {
  const usage = await getUsage(shop);
  const locked =
    usage.plan !== "free" &&
    usage.lockedUntil &&
    new Date() < new Date(usage.lockedUntil);
  return {
    current: usage.plan,
    usage: usage.usage,
    planPrice: PLAN_PRICE,
    planPriceAnnual: PLAN_PRICE_ANNUAL,
    planSavings: PLAN_ANNUAL_SAVINGS,
    planLimits: PLAN_LIMITS,
    // commitment window: downgrades take effect after this date
    lockedUntilLabel: locked ? fmtLockDate(usage.lockedUntil) : null,
    // scheduled downgrade, if any
    pendingPlan: usage.pendingPlan || null,
    currentInterval: usage.interval === "annual" ? "annual" : "monthly",
    frozen: !!usage.frozen,
    activated: null,
    cleanBillingParams: false,
    ...extra,
  };
}

const Q_APP_SUBSCRIPTION = `#graphql
  query AppSubscription($id: ID!) {
    node(id: $id) {
      ... on AppSubscription { id name status currentPeriodEnd }
    }
  }`;

// ─── Loader ──────────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { session, billing, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);

  const chargeId = url.searchParams.get("charge_id");
  const activate = url.searchParams.get("activate");

  if (chargeId && activate && BILLING_PLANS.includes(activate)) {
    // SECURITY: never trust the URL params alone — anyone could type them.
    // Confirm with Shopify what state this exact subscription is in before
    // touching the stored plan.
    const base = basePlan(activate);
    const interval = activate.endsWith("_annual") ? "annual" : "monthly";

    const { appSubscriptions } = await billing.check();
    const subs = appSubscriptions || [];
    const sub = subs.find(
      (s) =>
        s.name === activate &&
        (String(s.id).endsWith(`/${chargeId}`) || String(s.id) === chargeId),
    );
    // Another of our subscriptions still live next to this one means Shopify
    // deferred it (APPLY_ON_NEXT_BILLING_CYCLE): ACCEPTED is deprecated in
    // 2026-10, so an approved deferred subscription can already be listed as
    // ACTIVE. Only the one Shopify made current may set the plan.
    const currentSub = otherLiveSubscription(
      sub ? sub.id : `gid://shopify/AppSubscription/${chargeId}`,
      subs,
    );
    if (sub && currentSub) {
      await schedulePlanChange(shop, base, currentSub.currentPeriodEnd || undefined);
      return loaderData(shop, { cleanBillingParams: true });
    }
    if (sub) {
      // immediate activation (new purchase or prorated upgrade)
      await setPlan(shop, base, String(sub.id), {
        interval,
        lockedUntil: sub.currentPeriodEnd || undefined,
      });
      // Render the confirmation right away and tell the client to strip the
      // billing params from the URL in place — no second full-page reload.
      return loaderData(shop, { activated: base, cleanBillingParams: true });
    }

    // Not among active subscriptions — this may be a scheduled downgrade the
    // merchant just approved (APPLY_ON_NEXT_BILLING_CYCLE). Verify the charge
    // directly; only a non-terminal subscription with our name schedules a
    // change (ACCEPTED, or PENDING/ACTIVE now that ACCEPTED is deprecated).
    try {
      const res = await admin.graphql(Q_APP_SUBSCRIPTION, {
        variables: { id: `gid://shopify/AppSubscription/${chargeId}` },
      });
      const node = (await res.json())?.data?.node;
      const current = currentSub || subs[0];
      // A deferred change needs a current subscription to defer behind.
      if (
        current &&
        node?.name === activate &&
        SCHEDULABLE_STATUSES.includes(String(node?.status || "").toUpperCase())
      ) {
        await schedulePlanChange(
          shop,
          base,
          current?.currentPeriodEnd || undefined,
        );
        return loaderData(shop, { cleanBillingParams: true });
      }
    } catch {
      // verification failed — never change the plan on unverified params
    }
  }

  return loaderData(shop, { activated: url.searchParams.get("activated") });
};

// ─── Action ──────────────────────────────────────────────────────────────────
// Plan-change policy:
//   • UPGRADES apply immediately — Shopify replaces the subscription and
//     prorates the difference.
//   • DOWNGRADES (incl. cancel to Free) never cut a paid period short: they
//     take effect when the current billing period ends. Free = cancel the
//     subscription now (no renewal, no refund) but keep the plan until the
//     period ends. Lower paid tier = Shopify's APPLY_ON_NEXT_BILLING_CYCLE.
// Development stores (incl. the ones App Review uses) can't be charged real
// money: isDevelopmentStore lives in lib/billing-store.server.js, shared with
// the one-time migration quote.

// A dropped connection shows an inline error on the page, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { billing, session, admin } = await authenticate.admin(request);
  const form = await request.formData();
  const plan = String(form.get("plan") || "");
  const interval = String(form.get("interval") || "monthly");
  const shop = session.shop;
  // Test charges (no real money) on development stores, when not in
  // production, OR when BILLING_TEST is explicitly set — the last lets us
  // exercise the billing flow on prod without charging.
  const isTest = billingIsTest({
    billingTest: process.env.BILLING_TEST,
    nodeEnv: process.env.NODE_ENV,
    partnerDevelopment: await isDevelopmentStore(admin),
  });

  if (![...PLAN_ORDER].includes(plan)) return { error: "Invalid plan." };

  const usage = await getUsage(shop);
  const currentPlan = usage.plan;

  // After "cancel to Free" the plan runs until lockedUntil with pendingPlan
  // "free": picking the same plan again resubscribes (undoes the cancel). A
  // frozen subscription reads as Free but must still be able to choose a plan
  // or cancel, so the same-plan block doesn't apply to it either.
  const resubscribing =
    usage.pendingPlan === "free" && !usage.frozen && plan !== "free" && plan === currentPlan;
  if (
    !usage.frozen &&
    !resubscribing &&
    plan === currentPlan &&
    (plan === "free" || interval === usage.interval)
  ) {
    return { error: "You're already on this plan." };
  }

  // Live subscription state — currentPeriodEnd is authoritative (it advances
  // with every auto-renewal, unlike our stored lockedUntil).
  const { appSubscriptions } = await billing.check();
  const activeSub = (appSubscriptions || [])[0] || null;
  const periodEnd = activeSub?.currentPeriodEnd
    ? new Date(activeSub.currentPeriodEnd)
    : null;
  const inPaidPeriod =
    currentPlan !== "free" && periodEnd && new Date() < periodEnd;

  const currentIdx = PLAN_ORDER.indexOf(currentPlan);
  const targetIdx = PLAN_ORDER.indexOf(plan);
  const isUpgradeChange =
    targetIdx > currentIdx ||
    (targetIdx === currentIdx &&
      interval === "annual" &&
      usage.interval === "monthly");

  // Monthly → annual on the same plan while a paid downgrade is scheduled:
  // the deferred subscription is already approved and would sit next to the
  // new annual one, so the plan could flip to the scheduled tier early. Let
  // the scheduled change run first (cancel-to-Free keeps its resubscribe path).
  if (
    targetIdx === currentIdx &&
    plan !== "free" &&
    inPaidPeriod &&
    !usage.frozen &&
    usage.pendingPlan &&
    usage.pendingPlan !== "free"
  ) {
    return {
      error:
        "A change to {plan} is already scheduled for {date}. It will apply automatically when your current period ends.",
      errorVars: {
        plan: usage.pendingPlan[0].toUpperCase() + usage.pendingPlan.slice(1),
        date: fmtLockDate(usage.lockedUntil || periodEnd),
      },
    };
  }

  const billingPlan =
    plan === "free" ? null : interval === "annual" ? `${plan}_annual` : plan;
  const storeName = shop.replace(".myshopify.com", "");
  const returnUrl = billingPlan
    ? `https://admin.shopify.com/store/${storeName}/apps/${APP_HANDLE}/app/plan?activate=${billingPlan}`
    : null;

  // ── Downgrades during a paid period → scheduled, never immediate ────────────
  if (!isUpgradeChange && inPaidPeriod) {
    if (usage.pendingPlan) {
      return {
        error:
          "A change to {plan} is already scheduled for {date}. It will apply automatically when your current period ends.",
        errorVars: {
          plan: usage.pendingPlan[0].toUpperCase() + usage.pendingPlan.slice(1),
          date: fmtLockDate(usage.lockedUntil || periodEnd),
        },
      };
    }

    if (plan === "free") {
      // Stop the renewal now (no refund — the period was committed), keep the
      // paid plan until the period ends, then getUsage flips it to free.
      // Schedule FIRST: the CANCELLED webhook (possibly on the other machine)
      // must find pendingPlan set, or it drops the store to Free at once.
      await schedulePlanChange(shop, "free", periodEnd);
      let cancelledAny = false;
      try {
        for (const sub of appSubscriptions || []) {
          await billing.cancel({ subscriptionId: sub.id, isTest, prorate: false });
          cancelledAny = true;
        }
      } catch (err) {
        // Nothing was cancelled: the subscription still renews, so don't
        // leave a downgrade scheduled.
        if (!cancelledAny) {
          await schedulePlanChange(shop, null, usage.lockedUntil || null).catch(() => {});
        }
        throw err;
      }
      return { scheduled: "free", effectiveLabel: fmtLockDate(periodEnd) };
    }

    // Lower paid tier: merchant approves the new charge now; Shopify activates
    // it when the current billing cycle ends (no double charge). Our plan
    // updates via the ACTIVE webhook / the return-URL loader.
    await billing.request({
      plan: billingPlan,
      isTest,
      returnUrl,
      replacementBehavior: "APPLY_ON_NEXT_BILLING_CYCLE",
    });
    return null;
  }

  // ── Free (no active paid period) → immediate ────────────────────────────────
  if (plan === "free") {
    for (const sub of appSubscriptions || []) {
      await billing.cancel({ subscriptionId: sub.id, isTest, prorate: false });
    }
    await setPlan(shop, "free", null);
    // Return data (no redirect): React Router revalidates the loader in place,
    // keeping the authenticated embedded context. A bare redirect here can land
    // on a request without the App Bridge session token → the login screen.
    return { downgradedToFree: true };
  }

  // ── Upgrades (and changes outside a paid period) → immediate, prorated ─────
  // The same or a lower paid plan picked after "cancel to Free":
  // the period up to lockedUntil is already paid and the old subscription is
  // gone, so Shopify can't prorate — start the new one with that many trial
  // days instead of charging the same days twice.
  // Only for the same or a lower tier: a higher tier must not ride free on a
  // cheaper plan's paid period (e.g. Starter annual → cancel → Pro for a year).
  const afterCancel =
    usage.pendingPlan === "free" &&
    !usage.frozen &&
    plan !== "free" &&
    targetIdx <= currentIdx;
  const trialDays =
    afterCancel && !activeSub ? trialDaysUntil(usage.lockedUntil) : 0;
  await billing.request({
    plan: billingPlan,
    isTest,
    returnUrl,
    ...(trialDays > 0 ? { trialDays } : {}),
  });

  return null;
};

// ─── Styles ───────────────────────────────────────────────────────────────────
const pageStyles = `

  .zs-root {
    --zs-font-display: "Fraunces", Georgia, serif;
    --zs-font-body: "Hanken Grotesk", -apple-system, BlinkMacSystemFont, sans-serif;
    --zs-r-sm: 10px; --zs-r-md: 14px; --zs-r-lg: 20px;
    --zs-shadow-sm: 0 1px 2px rgba(58,49,40,.04), 0 2px 8px rgba(58,49,40,.05);
    --zs-shadow-md: 0 4px 14px rgba(58,49,40,.06), 0 18px 40px rgba(58,49,40,.06);
    --zs-shadow-clay: 0 10px 30px rgba(169,139,118,.28);
    font-family: var(--zs-font-body);
    -webkit-font-smoothing: antialiased;
    color: var(--zs-dark);
  }
  .zs-section-wrap { width: 100vw; position: relative; left: 50%; right: 50%; margin-left: -50vw; margin-right: -50vw; padding: 1.5rem; box-sizing: border-box; }
  .zs-wrap { max-width: 1280px; margin: 0 auto; width: 100%; }
  .zs-stack > * + * { margin-top: 26px; }

  @keyframes zsFadeUp { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: translateY(0); } }
  .zs-reveal { opacity: 0; animation: zsFadeUp .55s cubic-bezier(.2,.7,.2,1) forwards; }
  .zs-d1 { animation-delay: .04s; } .zs-d2 { animation-delay: .14s; } .zs-d3 { animation-delay: .24s; }

  /* ── Activated banner ── */
  .zs-activated { background: #eaf4e3; border: 1px solid #cfe6c0; color: #2e6b1a; border-radius: var(--zs-r-md); padding: 13px 20px; font-size: 14px; font-weight: 600; text-align: center; }

  /* ── Header ── */
  .zs-pricing-head { text-align: center; max-width: 620px; margin: 0 auto; }
  .zs-pricing-eyebrow { font-size: 11px; font-weight: 700; letter-spacing: 1.8px; text-transform: uppercase; color: var(--zs-clay); margin-bottom: 14px; }
  .zs-pricing-title { font-family: var(--zs-font-display); font-size: 38px; font-weight: 600; color: var(--zs-dark); line-height: 1.08; letter-spacing: -.02em; margin: 0 0 14px; }
  .zs-pricing-title em { font-style: italic; color: var(--zs-clay); }
  .zs-pricing-sub { font-size: 15px; color: var(--zs-muted); line-height: 1.65; margin: 0; }

  /* ── Toggle ── */
  .zs-toggle-wrap { display: flex; align-items: center; justify-content: center; gap: 14px; margin-top: 26px; flex-wrap: wrap; }
  .zs-toggle-label { font-size: 13px; font-weight: 600; color: var(--zs-muted); transition: color .15s; cursor: pointer; user-select: none; background: none; border: none; font-family: inherit; padding: 0; }
  .zs-toggle-label.active { color: var(--zs-dark); }
  .zs-toggle-cb { position: absolute; opacity: 0; width: 0; height: 0; pointer-events: none; }
  .zs-toggle-track { width: 52px; height: 28px; border-radius: 20px; background: var(--zs-clay); cursor: pointer; position: relative; flex-shrink: 0; display: inline-block; transition: background .2s; border: none; padding: 0; }
  .zs-toggle-knob { position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #fff; transition: transform .22s cubic-bezier(.2,.7,.2,1); box-shadow: 0 2px 4px rgba(0,0,0,.2); pointer-events: none; }
  .zs-toggle-track.annual .zs-toggle-knob { transform: translateX(24px); }
  .zs-save-badge { font-size: 11px; font-weight: 700; color: #3a7020; background: #eaf4e3; padding: 4px 10px; border-radius: 20px; }

  /* ── Grid ── */
  .zs-plan-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 18px; align-items: stretch; }

  /* ── Card ── */
  .zs-plan { background: var(--zs-white); border: 1px solid var(--zs-border); border-radius: var(--zs-r-lg); padding: 2rem 1.75rem; box-shadow: var(--zs-shadow-sm); display: flex; flex-direction: column; position: relative; transition: transform .2s, box-shadow .2s, border-color .2s; }
  .zs-plan:hover { transform: translateY(-4px); box-shadow: var(--zs-shadow-md); }
  .zs-plan.featured { background: var(--zs-dark); border-color: transparent; box-shadow: var(--zs-shadow-md); }
  .zs-plan.featured::before { content: ""; position: absolute; inset: 0; border-radius: var(--zs-r-lg); pointer-events: none; background: radial-gradient(circle at 85% 8%, rgba(169,139,118,.35) 0%, transparent 52%); }
  .zs-plan.current-plan { border-color: var(--zs-clay); box-shadow: 0 0 0 2px rgba(169,139,118,.25); }
  .zs-plan-badge { position: absolute; top: -13px; left: 50%; transform: translateX(-50%); background: var(--zs-clay); color: #fff; font-size: 11px; font-weight: 700; letter-spacing: .6px; text-transform: uppercase; padding: 6px 16px; border-radius: 20px; box-shadow: var(--zs-shadow-clay); white-space: nowrap; z-index: 2; }
  .zs-plan-badge.cur { background: var(--zs-sage-deep, #4a7c59); }

  .zs-plan-name { font-family: var(--zs-font-display); font-size: 22px; font-weight: 600; letter-spacing: -.01em; margin-bottom: 6px; position: relative; z-index: 1; }
  .zs-plan-tagline { font-size: 13px; color: var(--zs-muted); line-height: 1.5; margin-bottom: 22px; min-height: 38px; position: relative; z-index: 1; }
  .zs-plan.featured .zs-plan-name { color: #fff; }
  .zs-plan.featured .zs-plan-tagline { color: rgba(255,255,255,.75); }

  .zs-plan-price-row { display: flex; align-items: baseline; gap: 4px; margin-bottom: 4px; position: relative; z-index: 1; }
  .zs-plan-price { font-family: var(--zs-font-display); font-size: 44px; font-weight: 600; color: var(--zs-dark); line-height: 1; letter-spacing: -.02em; }
  .zs-plan.featured .zs-plan-price { color: #fff; }
  .zs-plan-period { font-size: 14px; color: var(--zs-muted); font-weight: 500; }
  .zs-plan.featured .zs-plan-period { color: rgba(255,255,255,.75); }
  .zs-plan-billed { font-size: 12px; color: var(--zs-muted); margin-bottom: 22px; min-height: 18px; position: relative; z-index: 1; }
  .zs-plan.featured .zs-plan-billed { color: rgba(255,255,255,.75); }

  .zs-plan-cta { width: 100%; padding: 13px; border-radius: var(--zs-r-sm); font-size: 14px; font-weight: 700; cursor: pointer; font-family: inherit; transition: transform .16s, box-shadow .16s, opacity .16s; margin-bottom: 26px; position: relative; z-index: 1; border: 1px solid var(--zs-border); background: var(--zs-white); color: var(--zs-dark); display: flex; align-items: center; justify-content: center; gap: 8px; text-decoration: none; box-sizing: border-box; }
  .zs-plan-cta:hover { border-color: var(--zs-clay); color: var(--zs-clay); }
  .zs-plan-cta.primary { background: var(--zs-clay); border-color: var(--zs-clay); color: #fff; box-shadow: var(--zs-shadow-clay); }
  .zs-plan-cta.primary:hover { transform: translateY(-2px); box-shadow: 0 14px 34px rgba(169,139,118,.4); color: #fff; }
  .zs-plan-cta.current { background: var(--zs-bg, #f7f4f1); border-color: var(--zs-border); color: var(--zs-muted); cursor: default; }
  .zs-plan-cta.current:hover { transform: none; border-color: var(--zs-border); color: var(--zs-muted); }
  .zs-plan-cta:disabled { opacity: .6; cursor: default; }
  .zs-spin { animation: zsRot 1s linear infinite; } @keyframes zsRot { to { transform: rotate(360deg); } }

  .zs-feat-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .8px; color: var(--zs-muted); margin-bottom: 14px; position: relative; z-index: 1; }
  .zs-plan.featured .zs-feat-label { color: rgba(255,220,130,.8); }
  .zs-feat-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 10px; flex: 1; position: relative; z-index: 1; }
  .zs-feat { display: flex; align-items: flex-start; gap: 9px; font-size: 13px; color: var(--zs-dark); line-height: 1.45; }
  .zs-plan.featured .zs-feat { color: rgba(255,255,255,.82); }
  .zs-feat-check { width: 17px; height: 17px; border-radius: 50%; background: #e8f0e3; color: #3a7020; display: flex; align-items: center; justify-content: center; flex-shrink: 0; margin-top: 1px; }
  .zs-plan.featured .zs-feat-check { background: rgba(255,255,255,.15); color: rgba(255,220,130,.9); }
  .zs-feat strong { font-weight: 700; }

  /* ── Usage ── */
  .zs-usage { background: var(--zs-white); border: 1px solid var(--zs-border); border-radius: var(--zs-r-lg); padding: 1.4rem 1.75rem; box-shadow: var(--zs-shadow-sm); }
  .zs-usage-title { font-family: var(--zs-font-display); font-size: 18px; font-weight: 600; margin-bottom: 16px; }
  .zs-usage-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px 24px; }
  .zs-usage-row { display: flex; flex-direction: column; gap: 4px; padding: 6px 0; }
  .zs-usage-label { display: flex; justify-content: space-between; font-size: 13px; color: var(--zs-muted); }
  .zs-usage-label b { color: var(--zs-dark); }
  .zs-bar-wrap { height: 4px; background: var(--zs-border); border-radius: 4px; overflow: hidden; }
  .zs-bar { height: 100%; border-radius: 4px; background: var(--zs-clay); transition: width .4s; }
  .zs-bar.warn { background: #e8a838; }
  .zs-bar.full { background: #d94f4f; }

  /* ── Trust strip ── */
  .zs-trust { display: flex; align-items: center; justify-content: center; gap: 32px; flex-wrap: wrap; padding: 1rem; }
  .zs-trust-item { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--zs-muted); font-weight: 500; }

  /* ── FAQ ── */
  .zs-faq-title { font-family: var(--zs-font-display); font-size: 24px; font-weight: 600; color: var(--zs-dark); text-align: center; letter-spacing: -.01em; margin-bottom: 20px; }
  .zs-faq-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .zs-faq-card { background: var(--zs-white); border: 1px solid var(--zs-border); border-radius: var(--zs-r-md); padding: 1.3rem 1.5rem; box-shadow: var(--zs-shadow-sm); }
  .zs-faq-q { font-size: 14px; font-weight: 700; color: var(--zs-dark); margin-bottom: 7px; }
  .zs-faq-a { font-size: 13px; color: var(--zs-muted); line-height: 1.6; }

  /* The app's sidebar takes 236px of the window, so four columns need a wide one. */
  @media (max-width: 1360px) { .zs-plan-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 640px) { .zs-plan-grid { grid-template-columns: minmax(0, 1fr); } .zs-faq-grid { grid-template-columns: 1fr; } .zs-usage-grid { grid-template-columns: 1fr 1fr; } .zs-pricing-title { font-size: 30px; } }
`;

// ─── Plan data ────────────────────────────────────────────────────────────────
const PLAN_META = {
  free: {
    tagline: "Try most data types with a small monthly allowance — no card needed.",
    featureLabel: "Includes",
    featured: false,
    badge: null,
  },
  starter: {
    tagline: "For active store moves — higher limits and weekly automatic sync.",
    featureLabel: "Everything in Free, plus",
    featured: false,
    badge: null,
  },
  growth: {
    tagline: "Higher limits across every data type, synced daily.",
    featureLabel: "Everything in Starter, plus",
    featured: true,
    badge: "★ Most Popular",
  },
  pro: {
    tagline: "Maximum limits for big migrations, synced every 6 hours.",
    featureLabel: "Everything in Growth, plus",
    featured: false,
    badge: null,
  },
};

const PLAN_NAME = { free: "Free", starter: "Starter", growth: "Growth", pro: "Pro" };

const TYPE_LABEL = {
  products: "Products",
  collections: "Collections",
  pages: "Pages",
  discounts: "Discounts",
  files: "Files",
  menus: "Menus",
  redirects: "Redirects",
  metaobjects: "Metaobjects",
  blogPosts: "Blog Posts",
  inventory: "Stock levels",
  translations: "Translations",
  metafields: "Metafields",
  orders: "Orders",
  customers: "Customers",
  giftCards: "Gift cards",
  policies: "Store policies",
  locations: "Locations",
  shipping: "Shipping",
  markets: "Markets",
  b2b: "B2B companies",
  sellingPlans: "Selling plans",
};

const DISPLAY_TYPES = [
  "products",
  "collections",
  "pages",
  "discounts",
  "files",
  "menus",
  "redirects",
  "metaobjects",
  "blogPosts",
  "metafields",
  "orders",
  "customers",
  "inventory",
  "translations",
  "giftCards",
  "policies",
  "locations",
  "shipping",
  "markets",
  "b2b",
  "sellingPlans",
];

const faqs = [
  {
    q: "What counts toward my monthly quota?",
    a: "Each new item created in this store by a migration or sync (product, page, file, etc.) counts once. Items that already exist and are skipped don't count, and updating an existing product, collection, page or other item during a sync doesn't count either. Stock levels and translations are different: every stock level or translation written counts, in a migration and in a sync. The counter resets every 30 days.",
  },
  {
    q: "What happens if I hit my limit?",
    a: "New items of that data type stop being created until your quota resets or you upgrade, and a migration stops writing stock levels or translations once their allowance is used. Other data types keep running. Existing data in both stores is never deleted.",
  },
  {
    q: "Can I change or cancel my plan later?",
    a: "Upgrades apply immediately — Shopify prorates so you only pay the difference. Downgrades and cancellations can be requested anytime but take effect at the end of your current billing period; you keep your paid features until then, and nothing is refunded mid-period.",
  },
  {
    q: "What happens to my product backups if I cancel?",
    a: "Backups stop when your paid plan ends, and the saved versions are deleted 7 days later. Choose any paid plan before then and every version is kept. Products in your store are not touched.",
  },
  {
    q: "Is there a free trial?",
    a: "The Free plan is yours forever with no credit card required — use it to try the app before upgrading. Paid plans are billed from day one through Shopify.",
  },
  {
    q: "How much order history can be migrated?",
    a: "All of it. ZS Store Sync & Backup has Shopify's approval to read a store's full order history, so orders are copied oldest first with their original dates; your plan's order allowance caps how many are migrated each month, not how far back they go. The source store has to accept the app's latest permissions once — until it does, Shopify shows only the last 60 days and the run log says so. Orders are copied as fulfilled, with their items, customer, taxes, shipping, discounts, payments and refunds; no emails are sent and stock is not changed.",
  },
  {
    q: "Does ZS Store Sync & Backup copy shipping, markets, B2B and subscriptions?",
    a: "Yes. Shipping copies delivery profiles, zones and rates (flat, price- or weight-based, and carrier-calculated rates when the same carrier is on the target), matching locations by name. Markets copies region markets with their countries, currency settings, language subfolders and price lists. B2B copies companies, their locations, contacts (linked to customers with the same email) and catalogs; Shopify allows B2B only on Shopify Plus, so the target must be a Plus store. Selling plans copies subscription, pre-order and try-before-you-buy plans and attaches them to the copied products — ZS Store Sync & Backup doesn't charge renewals, so plans that bill after checkout are copied only when you confirm that, and your subscription app has to manage them on the new store.",
  },
  {
    q: "What can't any app copy?",
    a: "Shopify keeps some settings out of every app: payments, checkout settings, notification email templates, taxes and duties, domains, staff accounts, store currency and time zone, local delivery, and the data that other apps keep. The Manual steps page lists each one with a direct link to the right settings page on your new store.",
  },
  {
    q: "Why do Orders and Customers sometimes fail to migrate?",
    a: "Both are Protected Customer Data, which Shopify releases to an app only after a separate approval. If that approval is not yet active for your store, those two data types are skipped and the job log says so — every other data type still migrates normally.",
  },
];

// Plan order for upgrade/downgrade comparison
const PLAN_ORDER = ["free", "starter", "growth", "pro"];

const fmt = (n) => {
  if (!n || n === 0) return "0";
  if (n >= 1000) return `${n / 1000}k`;
  return `${n}`;
};

const SYNC_FEATURE = {
  free: { text: "Automatic sync", ok: false },
  starter: { text: "Automatic sync — weekly", ok: true },
  growth: { text: "Automatic sync — daily", ok: true },
  pro: { text: "Automatic sync — every 6 hours", ok: true },
};

// Every plan has every data type; only the limits and the sync cadence differ.
// Store backup (store-backup-core.js BACKUP_PLANS; not imported: it uses node modules)
const STORE_BACKUP = { starter: { n: 500 }, growth: { n: 5000 }, pro: { n: 100000, every6h: true } };

function buildFeatures(planId, L, t) {
  if (!SYNC_FEATURE[planId]) return [];
  const sync = SYNC_FEATURE[planId];
  return [
    { text: t("{n} Products", { n: fmt(L.products) }), ok: true },
    { text: t("{n} Collections", { n: fmt(L.collections) }), ok: true },
    { text: t("{pages} Pages, {discounts} Discounts", { pages: fmt(L.pages), discounts: fmt(L.discounts) }), ok: true },
    {
      text: t("{files} Files, {menus} Menus, {redirects} Redirects", {
        files: fmt(L.files),
        menus: fmt(L.menus),
        redirects: fmt(L.redirects),
      }),
      ok: true,
    },
    { text: t("{n} Metaobjects", { n: fmt(L.metaobjects) }), ok: true },
    { text: t("{n} Blog Posts", { n: fmt(L.blogPosts) }), ok: true },
    { text: t("{n} Metafields", { n: fmt(L.metafields) }), ok: true },
    { text: t("{n} Stock level updates", { n: fmt(L.inventory) }), ok: true },
    { text: t("{n} Translated items", { n: fmt(L.translations) }), ok: true },
    {
      text: t("{orders} Orders (full history), {customers} Customers", {
        orders: fmt(L.orders),
        customers: fmt(L.customers),
      }),
      ok: true,
    },
    { text: t("{n} Gift cards, store policies", { n: fmt(L.giftCards) }), ok: true },
    {
      text: t("{locations} Locations, {shipping} Shipping profiles / zones with rates", {
        locations: fmt(L.locations),
        shipping: fmt(L.shipping),
      }),
      ok: (L.locations || 0) > 0,
    },
    // A type the plan doesn't have is left out: "0 Markets" reads like an offer.
    L.markets > 0 && { text: t("{n} Markets with currencies, languages and price lists", { n: fmt(L.markets) }), ok: true },
    L.sellingPlans > 0 && { text: t("{n} Selling plan groups (subscriptions, pre-orders)", { n: fmt(L.sellingPlans) }), ok: true },
    L.b2b > 0 && { text: t("{n} B2B companies with catalogs (Shopify Plus stores)", { n: fmt(L.b2b) }), ok: true },
    { text: t("Manual steps checklist for what Shopify keeps out of apps"), ok: true },
    { text: t(sync.text), ok: sync.ok },
    // every plan with automatic sync has it (app.sync.jsx, plan-features.js)
    { text: t("Instant sync: product changes copied about a minute after they are saved"), ok: sync.ok },
    { text: t("Price rules on sync (markup, markdown, rounding)"), ok: planHas(planId, "priceRules") },
    { text: t("Backup before sync, one-click restore (30 days)"), ok: planHas(planId, "backups") },
    {
      text: STORE_BACKUP[planId]?.every6h
        ? t("Product backup every 6 hours (up to {n} products), restore any saved version", { n: fmt(STORE_BACKUP[planId].n) })
        : STORE_BACKUP[planId]
          ? t("Daily product backup (up to {n} products), restore any saved version", { n: fmt(STORE_BACKUP[planId].n) })
          : t("Daily product backup and one-click restore"),
      ok: !!STORE_BACKUP[planId],
    },
    { text: t("Live stock sync from the source store"), ok: planHas(planId, "liveInventory") },
  ].filter(Boolean);
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function Plan() {
  const t = useT();
  const {
    current,
    usage,
    planPrice,
    planPriceAnnual,
    planSavings,
    planLimits,
    lockedUntilLabel,
    pendingPlan,
    currentInterval,
    activated,
    cleanBillingParams,
    frozen,
  } = useLoaderData();

  // Submit every plan change through one App Bridge fetcher. A native <form>
  // POST doesn't carry the embedded session token, so authenticate.admin fails
  // and renders the login screen — the fetcher uses App Bridge's fetch (token
  // attached), keeping us authenticated for both billing redirects and the
  // in-place free downgrade.
  const planFetcher = useFetcher();
  // Starts on the merchant's own billing interval, so the current plan reads
  // "Current Plan" instead of offering a switch nobody asked for.
  const [annual, setAnnual] = useState(current !== "free" && currentInterval === "annual");
  // Going back to Free asks first: backups are deleted afterwards.
  const [askFree, setAskFree] = useState(false);
  const goFree = () => planFetcher.submit({ plan: "free", interval: "monthly" }, { method: "post" });
  useEffect(() => {
    if (planFetcher.state === "idle" && planFetcher.data && !planFetcher.data.error) setAskFree(false);
  }, [planFetcher.state, planFetcher.data]);

  const submittingPlan =
    planFetcher.state !== "idle" ? planFetcher.formData?.get("plan") : null;
  // Just dropped to Free. Takes priority over any stale ?activated=<paid> param
  // left in the URL from an earlier upgrade.
  const justFree = planFetcher.data?.downgradedToFree;
  const bannerPlan = justFree ? "free" : activated;

  // After a paid plan activates, drop the one-time billing params (charge_id,
  // activate) from the URL in place — keeps host/shop/embedded intact and
  // avoids a second full-page reload.
  useEffect(() => {
    if (cleanBillingParams && typeof window !== "undefined") {
      const u = new URL(window.location.href);
      u.searchParams.delete("charge_id");
      u.searchParams.delete("activate");
      if (activated) u.searchParams.set("activated", activated);
      window.history.replaceState(null, "", u.pathname + u.search);
    }
  }, [cleanBillingParams, activated]);

  // After downgrading to Free, drop the stale ?activated=<paid> param so the old
  // banner can't reappear on a later load.
  useEffect(() => {
    if (justFree && typeof window !== "undefined") {
      const u = new URL(window.location.href);
      u.searchParams.delete("activated");
      window.history.replaceState(null, "", u.pathname + u.search);
    }
  }, [justFree]);

  const maxSavings = Math.max(...Object.values(planSavings));
  const planName = (id) => t(PLAN_NAME[id] || id);

  const priceLabel = (planId) => {
    const monthly = planPrice[planId];
    const yearly = planPriceAnnual[planId];
    const savings = planSavings[planId];
    if (monthly === 0)
      return { price: "$0", period: t("/mo"), billed: t("Free forever") };
    if (annual) {
      const perMo = (yearly / 12).toFixed(2);
      return {
        price: `$${perMo}`,
        period: t("/mo"),
        billed: t("${price}/yr · save {pct}%", { price: yearly, pct: savings }),
      };
    }
    return {
      price: `$${monthly}`,
      period: t("/mo"),
      billed: t("or ${price}/yr · save {pct}%", { price: yearly, pct: savings }),
    };
  };

  const isUpgrade = (planId) => {
    const currentIdx = PLAN_ORDER.indexOf(current);
    const targetIdx = PLAN_ORDER.indexOf(planId);
    return targetIdx > currentIdx;
  };

  const ctaLabel = (planId, inPaidPeriod = false) => {
    if (submittingPlan === planId) return t("Redirecting to Shopify…");
    const name = planName(planId);
    if (isUpgrade(planId)) return t("Upgrade to {plan}", { plan: name });
    // downgrades during a paid period are scheduled for the period's end
    return inPaidPeriod
      ? t("Downgrade to {plan} at period end", { plan: name })
      : t("Downgrade to {plan}", { plan: name });
  };

  const noteStyle = {
    background: "var(--zs-cream-tint)",
    border: "1px solid var(--zs-border)",
    color: "var(--zs-clay-deep)",
  };

  return (
    <s-page heading={t("Pricing Plans")} inlineSize="large">
      <style dangerouslySetInnerHTML={{ __html: brandStyles + pageStyles }} />

      <div className="zs-section-wrap">
        <div className="zs-root">
          <div className="zs-wrap zs-stack">
            {/* Activated banner */}
            {bannerPlan && (
              <div className="zs-activated zs-reveal zs-d1">
                ✓{" "}
                {t("Your {plan} plan is now active.", {
                  plan: <strong>{planName(bannerPlan)}</strong>,
                })}
              </div>
            )}

            {/* Scheduled downgrade notice */}
            {pendingPlan && (
              <div className="zs-activated zs-reveal zs-d1" style={noteStyle}>
                <Lock size={13} style={{ verticalAlign: "-2px" }} />{" "}
                {lockedUntilLabel
                  ? t("Your plan switches to {next} on {date}. You keep your {current} features until then.", {
                      next: <strong>{planName(pendingPlan)}</strong>,
                      date: <strong>{lockedUntilLabel}</strong>,
                      current: <strong>{planName(current)}</strong>,
                    })
                  : t("Your plan switches to {next} when your current period ends. You keep your {current} features until then.", {
                      next: <strong>{planName(pendingPlan)}</strong>,
                      current: <strong>{planName(current)}</strong>,
                    })}
                {pendingPlan === "free" && (
                  <div style={{ fontWeight: 400, marginTop: 6 }}>
                    {t("Your saved product backups are deleted 7 days after the paid plan ends. Press “Keep {plan}” before then to keep them.", { plan: planName(current) })}
                  </div>
                )}
              </div>
            )}

            {/* Just scheduled a free downgrade */}
            {planFetcher.data?.scheduled === "free" && !pendingPlan && (
              <div className="zs-activated zs-reveal zs-d1" style={noteStyle}>
                ✓{" "}
                {t("Downgrade scheduled — your plan switches to {plan} on {date}. No further charges.", {
                  plan: <strong>{planName("free")}</strong>,
                  date: <strong>{planFetcher.data.effectiveLabel}</strong>,
                })}
              </div>
            )}

            {/* Commitment notice (paid period, nothing scheduled) */}
            {lockedUntilLabel && !pendingPlan && (
              <div className="zs-activated zs-reveal zs-d1" style={noteStyle}>
                <Lock size={13} style={{ verticalAlign: "-2px" }} />{" "}
                {t("Your {plan} plan runs until {date}. Upgrades apply immediately (prorated by Shopify); downgrades and cancellations take effect on that date.", {
                  plan: <strong>{planName(current)}</strong>,
                  date: <strong>{lockedUntilLabel}</strong>,
                })}
              </div>
            )}

            {/* Action errors (e.g. attempted change while locked) */}
            {planFetcher.data?.error && !askFree && (
              <div
                className="zs-activated zs-reveal zs-d1"
                style={{
                  background: "#fbeaea",
                  border: "1px solid #f3d2d2",
                  color: "#9a3412",
                }}
              >
                {t(
                  planFetcher.data.error,
                  planFetcher.data.errorVars && {
                    ...planFetcher.data.errorVars,
                    plan: t(planFetcher.data.errorVars.plan),
                  },
                )}
              </div>
            )}

            {/* Shopify froze the subscription (unpaid bill) */}
            {frozen && (
              <div
                className="zs-activated zs-reveal zs-d1"
                style={{ background: "#fbeaea", border: "1px solid #f3d2d2", color: "#9a3412" }}
              >
                {t("Shopify has frozen your subscription, usually because a bill wasn't paid. Paid features are off and the Free limits apply until Shopify reactivates it.")}
              </div>
            )}

            {/* Header */}
            <div className="zs-pricing-head zs-reveal zs-d1">
              <div className="zs-pricing-eyebrow">{t("Pricing")}</div>
              <h1 className="zs-pricing-title">
                {t("Plans that grow {em}", { em: <em>{t("with your store")}</em> })}
              </h1>
              <p className="zs-pricing-sub">
                {t("Start free, upgrade when you're ready. Migrate and sync products, collections, pages, files, and more — billed securely through Shopify.")}
              </p>

              {/* These were <label>s with click handlers and no control to
                  label — invisible to keyboard and announced as nothing. The
                  middle one is the real control, exposed as a switch; the two
                  words either side are ordinary buttons that set it. */}
              <div className="zs-toggle-wrap">
                <button
                  type="button"
                  className={`zs-toggle-label ${!annual ? "active" : ""}`}
                  onClick={() => setAnnual(false)}
                >
                  {t("Monthly")}
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={annual}
                  aria-label={t("Bill annually")}
                  className={`zs-toggle-track ${annual ? "annual" : ""}`}
                  onClick={() => setAnnual((v) => !v)}
                >
                  <span className="zs-toggle-knob" />
                </button>
                <button
                  type="button"
                  className={`zs-toggle-label ${annual ? "active" : ""}`}
                  onClick={() => setAnnual(true)}
                >
                  {t("Annual")}
                </button>
                <span className="zs-save-badge">{t("Save up to {pct}%", { pct: maxSavings })}</span>
              </div>
            </div>

            {askFree && (
              <ConfirmPanel
                title={
                  lockedUntilLabel && !frozen
                    ? t("Cancel the {plan} plan and go back to Free on {date}?", { plan: planName(current), date: lockedUntilLabel })
                    : t("Cancel your subscription and go back to Free?")
                }
                cancel={t("Keep my plan")}
                confirm={submittingPlan === "free" ? t("Scheduling…") : t("Yes, go back to Free")}
                busy={!!submittingPlan}
                error={planFetcher.state === "idle" ? planFetcher.data?.error : null}
                onCancel={() => setAskFree(false)}
                onConfirm={goFree}
              >
                <ul>
                  <li>
                    {lockedUntilLabel && !frozen
                      ? t("You are not charged again. Your plan keeps working until {date}; the days already paid are not refunded.", { date: lockedUntilLabel })
                      : frozen
                        ? t("You are not charged again, and the paid features stay off.")
                        : t("You are not charged again. If days are already paid, your plan keeps working until they end; they are not refunded.")}
                  </li>
                  <li>{t("When the paid plan ends, automatic sync, instant sync, live stock sync and price rules stop, and the Free limits apply.")}</li>
                  <li><b>{t("Product backups stop too, and every saved version is deleted 7 days after the paid plan ends.")}</b></li>
                  <li>{t("Products, orders and other data in your stores are not touched.")}</li>
                </ul>
              </ConfirmPanel>
            )}

            {/* Plan cards */}
            <div className="zs-plan-grid zs-reveal zs-d2">
              {Object.keys(planPrice).map((planId) => {
                const isCurrent = current === planId;
                const isFree = planPrice[planId] === 0;
                const meta = PLAN_META[planId] || {};
                const { price, period, billed } = priceLabel(planId);

                return (
                  <div
                    key={planId}
                    className={`zs-plan${meta.featured ? " featured" : ""}${isCurrent ? " current-plan" : ""}`}
                  >
                    {isCurrent ? (
                      <div className="zs-plan-badge cur">✓ {t("Current")}</div>
                    ) : meta.badge ? (
                      <div className="zs-plan-badge">{t(meta.badge)}</div>
                    ) : null}

                    <div className="zs-plan-name">{planName(planId)}</div>
                    <div className="zs-plan-tagline">{t(meta.tagline)}</div>

                    <div className="zs-plan-price-row">
                      <span className="zs-plan-price">{price}</span>
                      <span className="zs-plan-period">{period}</span>
                    </div>
                    <div className="zs-plan-billed">{billed}</div>

                    {/* CTA */}
                    {isCurrent && !isFree && pendingPlan === "free" && !frozen ? (
                      // Cancelled to Free but still inside the paid period:
                      // let the merchant undo it (resubscribe, no double charge).
                      <planFetcher.Form method="post" style={{ marginBottom: 0 }}>
                        <input type="hidden" name="plan" value={planId} />
                        <input type="hidden" name="interval" value={currentInterval || "monthly"} />
                        <button
                          type="submit"
                          className="zs-plan-cta primary"
                          disabled={!!submittingPlan}
                        >
                          {submittingPlan === planId
                            ? t("Redirecting to Shopify…")
                            : t("Keep {plan}", { plan: planName(planId) })}
                        </button>
                      </planFetcher.Form>
                    ) : isCurrent && isFree && frozen ? (
                      // A frozen subscription reads as Free; it can still be
                      // cancelled outright.
                      <button
                        type="button"
                        className="zs-plan-cta"
                        disabled={!!submittingPlan}
                        onClick={() => setAskFree(true)}
                      >
                        {t("Cancel subscription")}
                      </button>
                    ) : isCurrent && !isFree && !frozen && annual !== (currentInterval === "annual") ? (
                      // Same plan, other billing interval (the toggle): monthly →
                      // annual applies now; annual → monthly at period end.
                      <planFetcher.Form method="post" style={{ marginBottom: 0 }}>
                        <input type="hidden" name="plan" value={planId} />
                        <input
                          type="hidden"
                          name="interval"
                          value={annual ? "annual" : "monthly"}
                        />
                        <button
                          type="submit"
                          className={`zs-plan-cta ${annual ? "primary" : ""}`}
                          disabled={
                            !!submittingPlan ||
                            (!!pendingPlan && (!annual || pendingPlan !== "free"))
                          }
                          title={
                            pendingPlan && (!annual || pendingPlan !== "free")
                              ? t("A plan change is already scheduled")
                              : !annual && lockedUntilLabel
                                ? t("Takes effect {date}", { date: lockedUntilLabel })
                                : undefined
                          }
                        >
                          {submittingPlan === planId
                            ? t("Redirecting to Shopify…")
                            : annual
                              ? t("Switch to annual billing")
                              : pendingPlan
                                ? t("Change scheduled")
                                : lockedUntilLabel
                                  ? t("Switch to monthly at period end")
                                  : t("Switch to monthly billing")}
                        </button>
                      </planFetcher.Form>
                    ) : isCurrent ? (
                      <button
                        type="button"
                        className="zs-plan-cta current"
                        disabled
                      >
                        ✓ {t("Current Plan")}
                      </button>
                    ) : isFree ? (
                      // Free has no charge to request: the panel above the cards
                      // asks first, then submits via the fetcher so it cancels
                      // in place (no reload) and the loader revalidates.
                        <button
                          type="button"
                          className="zs-plan-cta"
                          onClick={() => setAskFree(true)}
                          disabled={!!submittingPlan || !!pendingPlan}
                          title={
                            pendingPlan
                              ? t("A plan change is already scheduled")
                              : lockedUntilLabel
                                ? t("Takes effect {date}", { date: lockedUntilLabel })
                                : undefined
                          }
                        >
                          {submittingPlan === "free"
                            ? t("Scheduling…")
                            : pendingPlan
                              ? t("Change scheduled")
                              : lockedUntilLabel
                                ? t("Downgrade at period end")
                                : t("Downgrade to {plan}", { plan: planName("free") })}
                        </button>
                    ) : (
                      <planFetcher.Form
                        method="post"
                        style={{ marginBottom: 0 }}
                      >
                        <input type="hidden" name="plan" value={planId} />
                        <input
                          type="hidden"
                          name="interval"
                          value={annual ? "annual" : "monthly"}
                        />
                        <button
                          type="submit"
                          className={`zs-plan-cta ${isUpgrade(planId) && meta.featured ? "primary" : ""}`}
                          disabled={
                            !!submittingPlan ||
                            (!isUpgrade(planId) && !!pendingPlan)
                          }
                          title={
                            !isUpgrade(planId) && pendingPlan
                              ? t("A plan change is already scheduled")
                              : !isUpgrade(planId) && lockedUntilLabel
                                ? t("Takes effect {date}", { date: lockedUntilLabel })
                                : undefined
                          }
                        >
                          {!isUpgrade(planId) && pendingPlan
                            ? t("Change scheduled")
                            : ctaLabel(planId, !!lockedUntilLabel)}
                        </button>
                      </planFetcher.Form>
                    )}

                    <div className="zs-feat-label">{t(meta.featureLabel)}</div>
                    <ul className="zs-feat-list">
                      {buildFeatures(planId, planLimits[planId] || {}, t).map(
                        (f, i) => (
                          <li key={i} className="zs-feat">
                            <span className="zs-feat-check">
                              {f.ok ? (
                                <Check size={10} strokeWidth={3} />
                              ) : (
                                <span style={{ fontSize: 11 }}>—</span>
                              )}
                            </span>
                            <span style={f.ok ? undefined : { opacity: 0.72 }}>
                              {f.text}
                            </span>
                          </li>
                        ),
                      )}
                    </ul>
                  </div>
                );
              })}
            </div>

            <AffiliateReferralCard />

            {/* One-time migration done by the team, quoted and paid through Shopify. */}
            <MigrationQuoteCard />

            {/* Trust strip */}
            <div className="zs-trust zs-reveal zs-d3">
              <div className="zs-trust-item">
                <Lock size={15} /> {t("Secure Shopify billing")}
              </div>
              <div className="zs-trust-item">
                <Undo size={15} /> {t("Cancel anytime")}
              </div>
              <div className="zs-trust-item">
                <Zap size={15} /> {t("Instant activation")}
              </div>
              <div className="zs-trust-item">
                <MessageCircle size={15} /> {t("Human support")}
              </div>
            </div>

            {/* Usage */}
            {DISPLAY_TYPES.some((ty) => (usage[ty] || 0) > 0) && (
              <div className="zs-usage zs-reveal zs-d3">
                <div className="zs-usage-title">{t("Usage this billing period")}</div>
                <div className="zs-usage-grid">
                  {DISPLAY_TYPES.map((ty) => {
                    const used = usage[ty] || 0;
                    const lim = planLimits[current]?.[ty] || 0;
                    if (lim === 0 && used === 0) return null;
                    const pct = lim > 0 ? Math.min((used / lim) * 100, 100) : 0;
                    const barClass =
                      pct >= 100 ? "full" : pct >= 80 ? "warn" : "";
                    return (
                      <div key={ty} className="zs-usage-row">
                        <div className="zs-usage-label">
                          <span>{t(TYPE_LABEL[ty])}</span>
                          <span>
                            <b>{used}</b> / {lim}
                          </span>
                        </div>
                        <div className="zs-bar-wrap">
                          <div
                            className={`zs-bar ${barClass}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* FAQ */}
            <div className="zs-reveal zs-d3">
              <div className="zs-faq-title">{t("Frequently asked questions")}</div>
              <div className="zs-faq-grid">
                {faqs.map((f, i) => (
                  <div key={i} className="zs-faq-card">
                    <div className="zs-faq-q">{t(f.q)}</div>
                    <div className="zs-faq-a">{t(f.a)}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
