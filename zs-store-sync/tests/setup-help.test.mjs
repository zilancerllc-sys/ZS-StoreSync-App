// tests/setup-help.test.mjs — help before any ask (owner 2026-12-19)
import { test } from "node:test";
import assert from "node:assert/strict";
import { finishedRunWhere, twoDayEmailKind, setupHelpAllowed, SETUP_HELP_GAP_MS } from "../app/lib/setup-help.js";

test("finished runs: the store's own or copied from it, completed or partial, migrate or sync, no undo", () => {
  const w = finishedRunWhere("a.myshopify.com");
  assert.deepEqual(w.OR, [{ shop: "a.myshopify.com" }, { sourceShop: "a.myshopify.com" }]);
  assert.deepEqual(w.status.in.sort(), ["completed", "partial"]);
  assert.deepEqual(w.mode.in.sort(), ["migrate", "sync"]);
  assert.equal(w.undoOfJobId, null);
});

test("two-day email: feedback only after something was copied", () => {
  assert.equal(twoDayEmailKind({ finishedRuns: 1 }), "feedback");
  assert.equal(twoDayEmailKind({ finishedRuns: 2, isSourceOnly: true }), "feedback");
  assert.equal(twoDayEmailKind({ finishedRuns: 0 }), "setup");
  assert.equal(twoDayEmailKind({}), "setup");
  // the store that pulls gets the offer, not the one it copies from
  assert.equal(twoDayEmailKind({ finishedRuns: 0, isSourceOnly: true }), "none");
});

test("set-it-up request tells the team at most once a day", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  assert.equal(setupHelpAllowed(null, now), true);
  assert.equal(setupHelpAllowed(undefined, now), true);
  assert.equal(setupHelpAllowed("not a date", now), true);
  assert.equal(setupHelpAllowed(new Date(now - 60 * 60 * 1000), now), false);
  assert.equal(setupHelpAllowed(new Date(now - SETUP_HELP_GAP_MS), now), true);
  assert.equal(setupHelpAllowed(new Date(now - SETUP_HELP_GAP_MS - 1).toISOString(), now), true);
});
