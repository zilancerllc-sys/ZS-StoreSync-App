import { test } from "node:test";
import assert from "node:assert/strict";
import { newestFromReversedPage, newCodesMissing, segmentFate } from "../app/lib/discount-context.js";
import { giftCardNote, giftCardMarks } from "../app/lib/gift-card-note.js";
import { instantSyncLoops } from "../app/lib/instant-sync-graph.js";

// ── S1: every gift card marker in a note counts as copied ──────────────────
test("old-format notes (marker after the text) are found", () => {
  const old = "Birthday card [zss-gc-77] Copied by ZS StoreSync from gift card …1234";
  assert.deepEqual(giftCardMarks(old), ["77"]);
  assert.deepEqual(giftCardMarks("no marker here"), []);
  assert.deepEqual(giftCardMarks(null), []);
});

test("chained copies A→B→C carry both markers, so neither card is issued again", () => {
  // card 1 on A copied to B as card 2; card 2 copied to C
  const onB = giftCardNote("1", "AAAA", "For Sam");
  const onC = giftCardNote("2", "BBBB", onB);
  assert.deepEqual(giftCardMarks(onC), ["2", "1"]);
  // an old-format copy of a copy: B's marker first, C's own marker last
  const oldOnC = `${onB} [zss-gc-2] Copied by ZS StoreSync from gift card …BBBB`;
  const ids = giftCardMarks(oldOnC);
  assert.ok(ids.includes("2"), "the card's own marker is found even when it isn't first");
  assert.ok(ids.includes("1"));
});

// ── M1: segments of a discount whose create got no answer are kept ────────
test("segments are dropped only when the discount surely doesn't exist", () => {
  // made: in use
  assert.equal(segmentFate({ made: true, createSent: true, threw: false, segments: 1 }), "none");
  // nothing made
  assert.equal(segmentFate({ made: false, createSent: true, threw: true, segments: 0 }), "none");
  // skipped / failed before the create went out
  assert.equal(segmentFate({ made: false, createSent: false, threw: false, segments: 2 }), "drop");
  assert.equal(segmentFate({ made: false, createSent: false, threw: true, segments: 2 }), "drop");
  // Shopify answered with userErrors: not created
  assert.equal(segmentFate({ made: false, createSent: true, threw: false, segments: 1 }), "drop");
  // sent, then a timeout / lost connection / retry loop gave up: may exist
  assert.equal(segmentFate({ made: false, createSent: true, threw: true, segments: 1 }), "keep");
});

// ── L1: loops already on are found ─────────────────────────────────────────
test("existing instant sync loops are each reported once", () => {
  const edges = [
    { sourceShop: "a", ownerShop: "b" },
    { sourceShop: "b", ownerShop: "a" },
    { sourceShop: "c", ownerShop: "d" },
    { sourceShop: "d", ownerShop: "e" },
    { sourceShop: "e", ownerShop: "c" },
    { sourceShop: "x", ownerShop: "y" },
  ];
  const loops = instantSyncLoops(edges);
  assert.equal(loops.length, 2);
  const sets = loops.map((l) => [...new Set(l)].sort().join(","));
  assert.ok(sets.includes("a,b"));
  assert.ok(sets.includes("c,d,e"));
  assert.deepEqual(instantSyncLoops([{ sourceShop: "x", ownerShop: "y" }]), []);
});

// ── L2: the source's newest codes come from one reverse page ───────────────
test("newest codes are read from a newest-first page, not the end of a capped list", () => {
  // reverse: true page, newest first; the full list might have stopped long before these
  const edges = [
    { node: { code: "NEW3", asyncUsageCount: 0 } },
    { node: { code: "NEW2", asyncUsageCount: 1 } },
    { node: { code: "NEW1", asyncUsageCount: 0 } },
    { node: null },
  ];
  const newest = newestFromReversedPage(edges, 1);
  assert.deepEqual(newest, [
    { code: "NEW1", usable: true },
    { code: "NEW2", usable: false },
    { code: "NEW3", usable: true },
  ]);
  assert.deepEqual(newCodesMissing(newest, ["new1"]), ["NEW3"]);
  // only the first n of the page count
  assert.equal(newestFromReversedPage(edges, null, 2).length, 2);
  assert.deepEqual(newestFromReversedPage(edges, null, 2).map((x) => x.code), ["NEW2", "NEW3"]);
  assert.deepEqual(newestFromReversedPage(undefined, 1), []);
});
