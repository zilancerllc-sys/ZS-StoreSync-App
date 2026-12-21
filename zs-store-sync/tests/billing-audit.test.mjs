import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planFromSubscriptionName,
  effectivePlan,
  reconcileSubscriptionEvent,
  trialDaysUntil,
} from "../app/lib/plan-state.js";

const OLD = "gid://shopify/AppSubscription/1";
const NEW = "gid://shopify/AppSubscription/2";
const END = "2027-01-20T00:00:00Z";

// ── Subscription names ───────────────────────────────────────────────────────
test("planFromSubscriptionName maps monthly and annual keys, ignores others", () => {
  assert.deepEqual(planFromSubscriptionName("growth"), { plan: "growth", interval: "monthly" });
  assert.deepEqual(planFromSubscriptionName(" Pro_Annual "), { plan: "pro", interval: "annual" });
  assert.equal(planFromSubscriptionName("Some other app plan"), null);
  assert.equal(planFromSubscriptionName(undefined), null);
});

// ── Effective plan (owner dashboard / setup status / getUsage) ───────────────
test("effectivePlan: frozen counts as free", () => {
  assert.equal(effectivePlan({ plan: "pro", status: "frozen" }), "free");
});

test("effectivePlan: a scheduled change applies once its period has ended", () => {
  const now = Date.parse("2027-02-01T00:00:00Z");
  const sub = { plan: "pro", status: "active", pendingPlan: "free", lockedUntil: END };
  assert.equal(effectivePlan(sub, { now }), "free");
  assert.equal(effectivePlan(sub, { now: Date.parse("2027-01-01T00:00:00Z") }), "pro");
});

test("effectivePlan: complimentary stores are pro, missing rows are free", () => {
  assert.equal(effectivePlan({ plan: "free", status: "frozen" }, { comp: true }), "pro");
  assert.equal(effectivePlan(null), "free");
  assert.equal(effectivePlan({ plan: "growth", status: "active" }), "growth");
});

// ── Webhook reconcile ────────────────────────────────────────────────────────
test("CANCELLED(old) before ACTIVE(new): the still-active plan is set, not free", () => {
  const d = reconcileSubscriptionEvent({
    status: "CANCELLED",
    gid: OLD,
    name: "growth",
    active: [{ id: NEW, name: "pro", status: "ACTIVE", currentPeriodEnd: END }],
    rec: { plan: "growth", shopifyChargeId: OLD, status: "active" },
  });
  assert.deepEqual(d, { action: "set", plan: "pro", interval: "monthly", gid: NEW, lockedUntil: END });
});

test("end of a scheduled Pro→Starter downgrade keeps Starter", () => {
  const d = reconcileSubscriptionEvent({
    status: "CANCELLED",
    gid: OLD,
    name: "pro",
    active: [{ id: NEW, name: "starter_annual", status: "ACTIVE", currentPeriodEnd: END }],
    rec: { plan: "pro", shopifyChargeId: OLD, status: "active", pendingPlan: "starter" },
  });
  assert.equal(d.action, "set");
  assert.equal(d.plan, "starter");
  assert.equal(d.interval, "annual");
  assert.equal(d.gid, NEW);
});

test("CANCELLED with nothing of ours active falls back to the event logic", () => {
  const d = reconcileSubscriptionEvent({
    status: "CANCELLED",
    gid: OLD,
    name: "pro",
    active: [{ id: NEW, name: "someone_else", status: "ACTIVE" }],
    rec: { plan: "pro", shopifyChargeId: OLD },
  });
  assert.deepEqual(d, { action: "legacy" });
});

test("CANCELLED while the tracked subscription is still active changes nothing", () => {
  const d = reconcileSubscriptionEvent({
    status: "DECLINED",
    gid: NEW,
    name: "pro",
    active: [{ id: OLD, name: "growth", status: "ACTIVE", currentPeriodEnd: END }],
    rec: { plan: "growth", shopifyChargeId: OLD, status: "active", pendingPlan: "starter" },
  });
  assert.equal(d.action, "ignore");
});

test("a lookup failure keeps today's behaviour", () => {
  assert.deepEqual(
    reconcileSubscriptionEvent({ status: "CANCELLED", gid: OLD, name: "pro", active: null, rec: null }),
    { action: "legacy" },
  );
  assert.deepEqual(
    reconcileSubscriptionEvent({ status: "ACTIVE", gid: OLD, name: "pro", active: null, rec: null }),
    { action: "legacy" },
  );
});

test("a late ACTIVE for a replaced subscription is ignored", () => {
  const d = reconcileSubscriptionEvent({
    status: "ACTIVE",
    gid: OLD,
    name: "growth",
    active: [{ id: NEW, name: "pro", status: "ACTIVE" }],
    rec: { plan: "pro", shopifyChargeId: NEW, status: "active" },
  });
  assert.equal(d.action, "ignore");
});

test("an ACTIVE for a live subscription sets it, with Shopify's period end", () => {
  const d = reconcileSubscriptionEvent({
    status: "ACTIVE",
    gid: NEW,
    name: "pro",
    active: [{ id: NEW, name: "pro", status: "ACTIVE", currentPeriodEnd: END }],
    rec: { plan: "pro", shopifyChargeId: NEW, status: "frozen" },
  });
  assert.deepEqual(d, { action: "set", plan: "pro", interval: "monthly", gid: NEW, lockedUntil: END });
});

test("a repeat ACTIVE doesn't wipe a scheduled downgrade", () => {
  const d = reconcileSubscriptionEvent({
    status: "ACTIVE",
    gid: OLD,
    name: "pro",
    active: [{ id: OLD, name: "pro", status: "ACTIVE" }],
    rec: { plan: "pro", shopifyChargeId: OLD, status: "active", pendingPlan: "starter" },
  });
  assert.equal(d.action, "ignore");
});

test("an ACTIVE with an unknown name never changes the plan", () => {
  const d = reconcileSubscriptionEvent({ status: "ACTIVE", gid: NEW, name: "other", active: [], rec: null });
  assert.equal(d.action, "ignore");
});

// ── Resubscribe trial ────────────────────────────────────────────────────────
test("trialDaysUntil rounds up the days left and never goes negative", () => {
  const now = Date.parse("2027-01-10T12:00:00Z");
  assert.equal(trialDaysUntil(END, now), 10);
  assert.equal(trialDaysUntil("2027-01-10T13:00:00Z", now), 1);
  assert.equal(trialDaysUntil("2027-01-01T00:00:00Z", now), 0);
  assert.equal(trialDaysUntil(null, now), 0);
});
