import { test } from "node:test";
import assert from "node:assert/strict";
import {
  subscriptionRetryInputs,
  codesNeedChecking,
  newestSourceCodes,
  newCodesMissing,
  SUB_WARN_CYCLE,
  SUB_WARN_DEFAULTS,
  SUB_WARN_ONE_TIME,
} from "../app/lib/discount-context.js";
import { giftCardNote, giftCardMark, GIFT_CARD_NOTE_MAX } from "../app/lib/gift-card-note.js";
import { instantSyncCycle } from "../app/lib/instant-sync-graph.js";
import { redirectUnchanged } from "../app/lib/backup-core.js";
import { loadOnce } from "../app/lib/paging.js";

// ── M1: a discount for one-time AND subscription purchases ─────────────────
test("a both-ways discount is retried last as one-time only, with a warning", () => {
  const both = {
    title: "Both",
    recurringCycleLimit: 2,
    customerGets: { value: { percentage: 0.1 }, appliesOnSubscription: true, appliesOnOneTimePurchase: true },
  };
  const r = subscriptionRetryInputs(both);
  assert.equal(r.skip, undefined);
  assert.equal(r.inputs.length, 2);
  assert.deepEqual(r.warnings, [SUB_WARN_CYCLE, SUB_WARN_ONE_TIME]);
  assert.deepEqual(r.inputs[1], { title: "Both", customerGets: { value: { percentage: 0.1 } } });
  assert.match(SUB_WARN_ONE_TIME, /one-time purchases only; this store has no subscriptions/);

  // free shipping keeps the booleans at the top level; no cycle limit
  const fs = subscriptionRetryInputs({ title: "Ship", appliesOnSubscription: true, appliesOnOneTimePurchase: true });
  assert.deepEqual(fs.inputs, [{ title: "Ship" }]);
  assert.deepEqual(fs.warnings, [SUB_WARN_ONE_TIME]);

  // subscription-only is still skipped; defaults keep their own warning
  assert.ok(subscriptionRetryInputs({ customerGets: { appliesOnSubscription: true, appliesOnOneTimePurchase: false } }).skip);
  const d = subscriptionRetryInputs({ customerGets: { value: {}, appliesOnSubscription: false, appliesOnOneTimePurchase: true } });
  assert.deepEqual(d.warnings, [SUB_WARN_DEFAULTS]);
});

// ── M2: codes added on the source are found without paging every code ──────
test("new source codes are found from the newest page even when counts look complete", () => {
  // 10 codes on the source, the first 3 used up (limit 1); the copy holds all 7
  // usable + 3 copied before they were used up = 10. Then 2 codes are added
  // on the source and 2 more get used up: usable 7, copy 10 → counts say "ok".
  const nodes = [
    ...Array.from({ length: 10 }, (_, i) => ({ code: `C${i}`, asyncUsageCount: i < 5 ? 1 : 0 })),
    { code: "NEW1", asyncUsageCount: 0 },
    { code: "NEW2", asyncUsageCount: 0 },
  ];
  const newest = newestSourceCodes(nodes, 1);
  assert.equal(newest.length, 12);
  assert.equal(newest[0].usable, false);
  const targetNewest = Array.from({ length: 10 }, (_, i) => `c${9 - i}`); // newest first, other case
  const missing = newCodesMissing(newest, targetNewest);
  assert.deepEqual(missing, ["NEW1", "NEW2"]);
  assert.equal(codesNeedChecking(10, 7), false); // the old check would never page
  assert.equal(codesNeedChecking(10, 7, missing), true);

  // nothing new: the cheap path stays cheap
  const same = newCodesMissing(newestSourceCodes(nodes.slice(0, 10), 1), targetNewest);
  assert.deepEqual(same, []);
  assert.equal(codesNeedChecking(10, 5, same), false);

  // a new code already used up on the source isn't needed on the copy
  const usedNew = newestSourceCodes([...nodes.slice(0, 10), { code: "GONE", asyncUsageCount: 1 }], 1);
  assert.deepEqual(newCodesMissing(usedNew, targetNewest), []);

  // only the newest 250 source codes are compared
  const many = Array.from({ length: 600 }, (_, i) => ({ code: `M${i}`, asyncUsageCount: 0 }));
  const tail = newestSourceCodes(many, null);
  assert.equal(tail.length, 250);
  assert.equal(tail[0].code, "M350");
  assert.ok(tail.every((x) => x.usable));
  // count short still pages; unknown count still pages
  assert.equal(codesNeedChecking(5, 7, []), true);
  assert.equal(codesNeedChecking(null, 7, []), true);
});

// ── M4: the gift card marker survives a long note ──────────────────────────
test("gift card note puts the marker first and cuts the note after it", () => {
  const long = "x".repeat(6000);
  const n = giftCardNote("123", "ab12", long);
  assert.equal(n.length, GIFT_CARD_NOTE_MAX);
  assert.ok(n.startsWith("[zss-gc-123] Copied by ZS StoreSync from gift card …ab12"));
  assert.equal(giftCardMark(n), "123");
  assert.equal(giftCardNote("9", "zz", ""), "[zss-gc-9] Copied by ZS StoreSync from gift card …zz");
  assert.equal(giftCardNote("9", "zz", null), "[zss-gc-9] Copied by ZS StoreSync from gift card …zz");
  // notes written before (marker after the source note) still match
  assert.equal(giftCardMark("Birthday card [zss-gc-77] Copied by ZS StoreSync from gift card …1234"), "77");
  assert.equal(giftCardMark("no marker here"), null);
  assert.equal(giftCardMark(null), null);
});

// ── L1: loops across the whole instant-sync graph ───────────────────────────
test("instant sync refuses any loop, not only the direct reverse", () => {
  // edges: changes flow sourceShop → ownerShop
  const edges = [
    { sourceShop: "a", ownerShop: "b" }, // A→B
    { sourceShop: "b", ownerShop: "c" }, // B→C
  ];
  // turning on C→A (owner a, source c) closes A→B→C→A
  assert.deepEqual(instantSyncCycle(edges, "a", "c"), ["c", "a", "b", "c"]);
  // the direct reverse is a loop too
  assert.ok(instantSyncCycle([{ sourceShop: "a", ownerShop: "b" }], "a", "b"));
  // a chain without a loop is fine
  assert.equal(instantSyncCycle(edges, "d", "c"), null);
  assert.equal(instantSyncCycle(edges, "c", "d"), null);
  // re-enabling an existing pairing doesn't count itself
  assert.equal(instantSyncCycle(edges, "b", "a"), null);
  // a store syncing from itself
  assert.ok(instantSyncCycle([], "a", "a"));
  // a branch elsewhere doesn't matter; a long loop is found
  const big = [
    { sourceShop: "a", ownerShop: "x" },
    { sourceShop: "a", ownerShop: "b" },
    { sourceShop: "b", ownerShop: "c" },
    { sourceShop: "c", ownerShop: "d" },
  ];
  assert.deepEqual(instantSyncCycle(big, "a", "d"), ["d", "a", "b", "c", "d"]);
});

// ── L2: a redirect already pointing at the same place isn't sent ───────────
test("redirect with the same target is unchanged", () => {
  assert.equal(redirectUnchanged({ path: "/a", target: "/b" }, { path: "/a", target: "/b" }), true);
  assert.equal(redirectUnchanged({ path: "/a", target: "/b" }, { path: "/a", target: "/c" }), false);
  assert.equal(redirectUnchanged(null, { path: "/a", target: "/b" }), false);
});

// ── L4: a failed read isn't kept; tried once more, then "couldn't check" ────
test("loadOnce keeps only a complete read and retries a failure once", async () => {
  const cache = new Map();
  const fails = new Map();
  let calls = 0;
  const failing = async () => {
    calls++;
    throw new Error("boom");
  };
  await assert.rejects(loadOnce(cache, fails, "Order", failing), /boom/);
  assert.equal(cache.has("Order"), false); // nothing partial kept
  await assert.rejects(loadOnce(cache, fails, "Order", failing), /boom/);
  await assert.rejects(loadOnce(cache, fails, "Order", failing), /boom/); // no third read
  assert.equal(calls, 2);

  // a failure, then a success: kept and not read again
  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) throw new Error("once");
    return new Set(["zss-order-1"]);
  };
  await assert.rejects(loadOnce(cache, fails, "DraftOrder", flaky));
  const v = await loadOnce(cache, fails, "DraftOrder", flaky);
  assert.ok(v.has("zss-order-1"));
  assert.equal(await loadOnce(cache, fails, "DraftOrder", flaky), v);
  assert.equal(n, 2);
});
