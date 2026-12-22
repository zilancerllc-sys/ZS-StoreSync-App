import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  upgradeReplacementBehavior,
  legacyActiveDecision,
} from "../app/lib/plan-state.js";

test("upgrades replace the current subscription immediately", () => {
  assert.equal(upgradeReplacementBehavior(true), "APPLY_IMMEDIATELY");
  assert.equal(upgradeReplacementBehavior(false), undefined);
});

test("plan action passes the replacement behavior on the immediate path", () => {
  const src = readFileSync(new URL("../app/routes/app.plan.jsx", import.meta.url), "utf8");
  assert.match(src, /upgradeReplacementBehavior\(isUpgradeChange\)/);
  assert.match(src, /useState\(currentInterval === "annual"\)/);
});

test("ACTIVE with a failed lookup retries while installed, applies only without a session", () => {
  assert.equal(legacyActiveDecision({ installed: true }), "retry");
  assert.equal(legacyActiveDecision({ installed: false }), "set");
});
