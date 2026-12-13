import { test } from "node:test";
import assert from "node:assert/strict";
import {
  topUpCodeBatches,
  missingCodeBatches,
  codeReadCapped,
  MAX_CODES_READ,
} from "../app/lib/discount-codes.js";
import { newestFromReversedPage, newCodesMissing, codesNeedChecking } from "../app/lib/discount-context.js";
import { mergeLogTail, LOG_TRIMMED } from "../app/lib/log-chunks.js";
import { giftCardNote, giftCardMarks, undoneGiftCardNote } from "../app/lib/gift-card-note.js";

const flat = (batches) => batches.flat().map((c) => c.code);

// ── M1: discounts over the code cap get their newest codes ────────────────
test("the full read stops at its cap", () => {
  assert.equal(MAX_CODES_READ, 100000);
  assert.equal(codeReadCapped(100000), true);
  assert.equal(codeReadCapped(99999), false);
});

test("newest source codes past the cap are added, used-up ones are not", () => {
  // the capped full read holds the oldest codes, all already on the copy
  const codes = ["A1", "A2", "A3"];
  const have = ["A1", "A2", "A3"];
  // newest page (reverse: true, newest first) holds codes past the cap
  const newest = newestFromReversedPage(
    [
      { node: { code: "N3", asyncUsageCount: 0 } },
      { node: { code: "N2", asyncUsageCount: 1 } }, // used up (limit 1)
      { node: { code: "N1", asyncUsageCount: 0 } },
    ],
    1,
  );
  // before: only the capped list was compared, so nothing was ever added
  assert.deepEqual(missingCodeBatches(codes, have), []);
  assert.deepEqual(flat(topUpCodeBatches(codes, newest, have, [])), ["N1", "N3"]);
});

test("codes on the copy's newest page aren't sent again", () => {
  const newest = [
    { code: "N1", usable: true },
    { code: "n2", usable: true },
  ];
  // the copy's capped full read lacks them, its newest page has N2
  assert.deepEqual(flat(topUpCodeBatches(["A1"], newest, ["A1"], ["N2"])), ["N1"]);
  // a code in both the capped list and the newest page is sent once
  assert.deepEqual(flat(topUpCodeBatches(["X"], [{ code: "x", usable: true }], [], [])), ["X"]);
});

test("a gap only in the newest page is filled from that page (no full read)", () => {
  const newest = [
    { code: "OLD", usable: true },
    { code: "NEW", usable: true },
  ];
  const targetNewest = ["OLD"];
  const missingNewest = newCodesMissing(newest, targetNewest);
  // the copy holds as many codes as the source: the count is fine...
  assert.equal(codesNeedChecking(100000, 100000), false);
  // ...and the newest page shows the gap
  assert.equal(codesNeedChecking(100000, 100000, missingNewest), true);
  assert.deepEqual(flat(missingCodeBatches(missingNewest, targetNewest)), ["NEW"]);
});

// ── L1: chunks that stop short get the rest from logJson ───────────────────
test("untrimmed logJson: lines after the chunks are appended by count", () => {
  const chunks = ["a", "b", "c"];
  assert.deepEqual(mergeLogTail(chunks, ["a", "b", "c", "d", "e"]), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(mergeLogTail(chunks, ["a", "b", "c"]), chunks);
  assert.deepEqual(mergeLogTail(chunks, []), chunks);
  assert.deepEqual(mergeLogTail([], ["x"]), ["x"]);
});

test("trimmed logJson: matched at the chunks' last lines", () => {
  const chunks = ["l1", "l2", "l3", "l4"];
  const log = [LOG_TRIMMED, "l3", "l4", "l5", "l6"];
  assert.deepEqual(mergeLogTail(chunks, log), ["l1", "l2", "l3", "l4", "l5", "l6"]);
});

test("a repeated line is matched where the chunks' tail lines up", () => {
  const chunks = ["x", "dup", "y", "dup"];
  // "dup" appears twice in logJson; only the second follows "y"
  const log = [LOG_TRIMMED, "y", "dup", "z", "dup", "w"];
  assert.deepEqual(mergeLogTail(chunks, log), ["x", "dup", "y", "dup", "z", "dup", "w"]);
});

test("logJson behind the chunks adds nothing; a gap is marked", () => {
  const chunks = ["l1", "l2", "l3", "l4"];
  assert.deepEqual(mergeLogTail(chunks, [LOG_TRIMMED, "l2", "l3"]), chunks);
  const merged = mergeLogTail(["l1", "l2"], [LOG_TRIMMED, "l8", "l9"]);
  assert.equal(merged.length, 5);
  assert.deepEqual(merged.slice(0, 2), ["l1", "l2"]);
  assert.deepEqual(merged.slice(-2), ["l8", "l9"]);
});

// ── L3: a gift card Undo deactivated no longer blocks a new copy ───────────
test("Undo's note change removes every marker", () => {
  const note = giftCardNote("123", "ABCD", "For Sam");
  assert.deepEqual(giftCardMarks(note), ["123"]);
  const undone = undoneGiftCardNote(note);
  assert.deepEqual(giftCardMarks(undone), []);
  assert.match(undone, /\[zss-gc-undone-123\]/);
  assert.match(undone, /For Sam/);
  // chained copy: both markers changed
  const chained = giftCardNote("2", "BBBB", giftCardNote("1", "AAAA", "x"));
  assert.deepEqual(giftCardMarks(undoneGiftCardNote(chained)), []);
});

test("notes without a marker are left alone; the result fits Shopify's limit", () => {
  assert.equal(undoneGiftCardNote("plain note"), null);
  assert.equal(undoneGiftCardNote(null), null);
  const long = giftCardNote("9", "ZZZZ", "n".repeat(6000));
  assert.ok(undoneGiftCardNote(long).length <= 5000);
  // an undone note stays undone (nothing to change a second time)
  assert.equal(undoneGiftCardNote(undoneGiftCardNote(long)), null);
});
