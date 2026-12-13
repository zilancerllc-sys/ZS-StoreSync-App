import { test } from "node:test";
import assert from "node:assert/strict";
import { billingIsTest } from "../app/lib/billing-test.js";
import { paidFeaturesToTurnOff } from "../app/lib/plan-features.js";
import { splitStatusText, tStatus } from "../app/lib/status-text.js";
import { makeT } from "../app/i18n/index.js";

// ── Test charges ────────────────────────────────────────────────────────────
test("billingIsTest: development stores always get a test charge in production", () => {
  assert.equal(
    billingIsTest({ billingTest: undefined, nodeEnv: "production", partnerDevelopment: true }),
    true,
  );
});

test("billingIsTest: a real store in production gets a real charge", () => {
  assert.equal(
    billingIsTest({ billingTest: undefined, nodeEnv: "production", partnerDevelopment: false }),
    false,
  );
  // a failed lookup is passed as false / undefined → real charge
  assert.equal(billingIsTest({ nodeEnv: "production" }), false);
});

test("billingIsTest: env flags still force test charges", () => {
  assert.equal(billingIsTest({ billingTest: "true", nodeEnv: "production", partnerDevelopment: false }), true);
  assert.equal(billingIsTest({ billingTest: undefined, nodeEnv: "development", partnerDevelopment: false }), true);
  assert.equal(billingIsTest({ billingTest: "false", nodeEnv: "production", partnerDevelopment: false }), false);
});

// ── Downgrade turn-off ──────────────────────────────────────────────────────
test("paidFeaturesToTurnOff: Free loses instant sync and live stock", () => {
  assert.deepEqual(paidFeaturesToTurnOff("free"), { instantSync: true, liveInventory: true });
});

test("paidFeaturesToTurnOff: Starter keeps instant sync, loses live stock", () => {
  assert.deepEqual(paidFeaturesToTurnOff("starter"), { instantSync: false, liveInventory: true });
});

test("paidFeaturesToTurnOff: Growth and Pro keep both", () => {
  for (const plan of ["growth", "pro"]) {
    assert.deepEqual(paidFeaturesToTurnOff(plan), { instantSync: false, liveInventory: false });
  }
});

test("paidFeaturesToTurnOff: an unknown plan is treated as having nothing", () => {
  assert.deepEqual(paidFeaturesToTurnOff("bogus"), { instantSync: true, liveInventory: true });
});

// ── Stored status lines → translation key + values ─────────────────────────
test("splitStatusText: schedule plan pause", () => {
  const r = splitStatusText("Paused — the starter plan does not include Once a day syncs.");
  assert.equal(r.key, "Paused — the {plan} plan does not include {frequency} syncs.");
  assert.deepEqual(r.vars, { plan: "Starter", frequency: "Once a day" });
  assert.deepEqual(r.translate, ["plan", "frequency"]);
});

test("splitStatusText: live stock pause reasons", () => {
  assert.deepEqual(
    splitStatusText("Blue Tee / M would change by 1500 units (your limit is 1000)"),
    {
      key: "{label} would change by {change} units (your limit is {limit})",
      vars: { label: "Blue Tee / M", change: "1500", limit: "1000" },
      translate: [],
    },
  );
  assert.equal(
    splitStatusText("25 variants would drop to 0 at once (your limit is 20)").key,
    "{count} variants would drop to 0 at once (your limit is {limit})",
  );
});

test("splitStatusText: live run summaries with and without failures", () => {
  assert.deepEqual(splitStatusText("3 updated · 4 already right · 1 skipped").vars, {
    updated: "3",
    unchanged: "4",
    skipped: "1",
  });
  assert.deepEqual(splitStatusText("3 updated · 4 already right · 1 skipped · 2 failed").vars, {
    updated: "3",
    unchanged: "4",
    skipped: "1",
    failed: "2",
  });
});

test("splitStatusText: fixed strings pass through unchanged", () => {
  const s = "Turned off — this store pairing was removed.";
  assert.deepEqual(splitStatusText(s), { key: s, vars: null, translate: [] });
});

test("tStatus: translates the key and the word values", () => {
  const t = makeT({
    "Paused — the {plan} plan does not include {frequency} syncs.": "Pausiert — {plan} / {frequency}",
    Starter: "Starter-DE",
    "Once a day": "Einmal täglich",
  });
  assert.equal(
    tStatus(t, "Paused — the starter plan does not include Once a day syncs."),
    "Pausiert — Starter-DE / Einmal täglich",
  );
  assert.equal(tStatus(t, ""), "");
  assert.equal(tStatus(t, "Unknown line"), "Unknown line");
});
