import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileSubscriptionEvent } from "../app/lib/plan-state.js";
import { isStillInstalled } from "../app/lib/uninstall-guard.js";

const PRO_M = "gid://shopify/AppSubscription/1";
const PRO_A = "gid://shopify/AppSubscription/2";
const GROWTH = "gid://shopify/AppSubscription/3";
const END = "2027-01-20T00:00:00Z";
const BEFORE = Date.parse("2027-01-05T00:00:00Z");
const AFTER = Date.parse("2027-01-21T00:00:00Z");

const pendingGrowth = (chargeId) => ({
  plan: "pro",
  interval: "monthly",
  shopifyChargeId: chargeId,
  status: "active",
  pendingPlan: "growth",
  lockedUntil: END,
});

test("CANCELLED(Pro monthly) with a deferred Growth listed first picks Pro annual, not Growth", () => {
  const d = reconcileSubscriptionEvent({
    status: "CANCELLED",
    gid: PRO_M,
    name: "pro",
    active: [
      { id: GROWTH, name: "growth", status: "ACTIVE", currentPeriodEnd: END },
      { id: PRO_A, name: "pro_annual", status: "ACTIVE", currentPeriodEnd: "2028-01-05T00:00:00Z" },
    ],
    rec: pendingGrowth(PRO_M),
    now: BEFORE,
  });
  assert.equal(d.action, "set");
  assert.equal(d.plan, "pro");
  assert.equal(d.gid, PRO_A);
});

test("a late CANCELLED for an older subscription keeps the tracked one, even with a deferred one listed", () => {
  const d = reconcileSubscriptionEvent({
    status: "CANCELLED",
    gid: "gid://shopify/AppSubscription/0",
    name: "starter",
    active: [
      { id: GROWTH, name: "growth", status: "ACTIVE", currentPeriodEnd: END },
      { id: PRO_M, name: "pro", status: "ACTIVE", currentPeriodEnd: END },
    ],
    rec: pendingGrowth(PRO_M),
    now: BEFORE,
  });
  assert.equal(d.action, "ignore");
});

test("an untracked CANCELLED with only the deferred one left changes nothing before lockedUntil", () => {
  const d = reconcileSubscriptionEvent({
    status: "CANCELLED",
    gid: "gid://shopify/AppSubscription/0",
    name: "starter",
    active: [{ id: GROWTH, name: "growth", status: "ACTIVE", currentPeriodEnd: END }],
    rec: pendingGrowth(PRO_A),
    now: BEFORE,
  });
  assert.equal(d.action, "ignore");
});

test("the tracked subscription ending hands over to the deferred one (normal downgrade)", () => {
  for (const now of [BEFORE, AFTER]) {
    const d = reconcileSubscriptionEvent({
      status: "CANCELLED",
      gid: PRO_M,
      name: "pro",
      active: [{ id: GROWTH, name: "growth", status: "ACTIVE", currentPeriodEnd: END }],
      rec: pendingGrowth(PRO_M),
      now,
    });
    assert.equal(d.action, "set");
    assert.equal(d.plan, "growth");
    assert.equal(d.gid, GROWTH);
  }
});

test("isStillInstalled: only a real installation answer counts", () => {
  assert.equal(isStillInstalled({ data: { currentAppInstallation: { id: "gid://shopify/AppInstallation/1" } } }), true);
  assert.equal(isStillInstalled({ data: { currentAppInstallation: null } }), false);
  assert.equal(isStillInstalled({ errors: [{ message: "Invalid API key or access token" }] }), false);
  assert.equal(isStillInstalled(null), false);
  assert.equal(isStillInstalled(undefined), false);
});
