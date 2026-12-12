import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewPromptDue, reviewPromptCode } from "../app/lib/review-ask.js";

const now = Date.parse("2026-12-12T12:00:00Z");
const day = 86400000;

test("asks only after a completed run", () => {
  assert.equal(reviewPromptDue({ finishedRuns: 0 }, now), false);
  assert.equal(reviewPromptDue({ finishedRuns: 1 }, now), true);
});

test("30-day gap after the last prompt", () => {
  assert.equal(reviewPromptDue({ finishedRuns: 2, lastPromptAt: new Date(now - 10 * day) }, now), false);
  assert.equal(reviewPromptDue({ finishedRuns: 2, lastPromptAt: new Date(now - 31 * day) }, now), true);
});

test("never after a review or for no-ask stores", () => {
  assert.equal(reviewPromptDue({ finishedRuns: 1, everReviewed: true }, now), false);
  assert.equal(reviewPromptDue({ finishedRuns: 1, reviewedAt: new Date(now - day) }, now), false);
  assert.equal(reviewPromptDue({ finishedRuns: 1, reviewedAt: new Date(0) }, now), true);
  assert.equal(reviewPromptDue({ finishedRuns: 1, noAsk: true }, now), false);
});

test("unknown codes are stored as other", () => {
  assert.equal(reviewPromptCode("Already-Reviewed"), "already-reviewed");
  assert.equal(reviewPromptCode("<script>"), "other");
});
