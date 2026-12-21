import { test } from "node:test";
import assert from "node:assert/strict";
import {
  reconcileSubscriptionEvent,
  otherLiveSubscription,
  SCHEDULABLE_STATUSES,
} from "../app/lib/plan-state.js";

const OLD = "gid://shopify/AppSubscription/1";
const NEW = "gid://shopify/AppSubscription/2";
const END = "2027-01-20T00:00:00Z";

test("otherLiveSubscription finds the other ACTIVE subscription of ours only", () => {
  const list = [
    { id: NEW, name: "starter", status: "ACTIVE" },
    { id: OLD, name: "growth", status: "ACTIVE", currentPeriodEnd: END },
    { id: "gid://shopify/AppSubscription/3", name: "someone_else", status: "ACTIVE" },
  ];
  assert.equal(otherLiveSubscription(NEW, list)?.id, OLD);
  assert.equal(otherLiveSubscription(NEW, [list[0]]), null);
  assert.equal(otherLiveSubscription(NEW, [list[0], { ...list[1], status: "CANCELLED" }]), null);
  assert.equal(otherLiveSubscription(NEW, null), null);
});

test("return URL statuses: ACCEPTED is deprecated, PENDING/ACTIVE also schedule, terminal never", () => {
  for (const s of ["ACCEPTED", "ACTIVE", "PENDING"]) assert.ok(SCHEDULABLE_STATUSES.includes(s));
  for (const s of ["CANCELLED", "DECLINED", "EXPIRED", "FROZEN"]) assert.ok(!SCHEDULABLE_STATUSES.includes(s));
});

test("ACTIVE for a deferred sub next to the tracked one schedules, never sets", () => {
  const d = reconcileSubscriptionEvent({
    status: "ACTIVE",
    gid: NEW,
    name: "starter",
    active: [
      { id: OLD, name: "growth", status: "ACTIVE", currentPeriodEnd: END },
      { id: NEW, name: "starter", status: "ACTIVE" },
    ],
    rec: { plan: "growth", shopifyChargeId: OLD, status: "active" },
  });
  assert.deepEqual(d, { action: "schedule", plan: "starter", effectiveAt: END });
});

test("once the old sub is gone, the deferred sub's ACTIVE sets the plan", () => {
  const d = reconcileSubscriptionEvent({
    status: "ACTIVE",
    gid: NEW,
    name: "starter",
    active: [{ id: NEW, name: "starter", status: "ACTIVE", currentPeriodEnd: END }],
    rec: { plan: "growth", shopifyChargeId: OLD, status: "active", pendingPlan: "starter" },
  });
  assert.equal(d.action, "set");
  assert.equal(d.plan, "starter");
});
