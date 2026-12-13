import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectRedeemCodes,
  extraCodeBatches,
  shippingDestinationInput,
  bxgyEffectInput,
  CODE_BATCH,
} from "../app/lib/discount-codes.js";

const page = (codes, next) => ({
  pageInfo: { hasNextPage: !!next, endCursor: next || null },
  edges: codes.map((code) => ({ node: { code } })),
});

test("reads every page of codes, following cursors", async () => {
  const pages = { null: page(["A", "B"], "c1"), c1: page(["C"], "c2"), c2: page(["D"]) };
  const seen = [];
  const codes = await collectRedeemCodes(async (cursor) => {
    seen.push(cursor);
    return pages[cursor];
  });
  assert.deepEqual(codes, ["A", "B", "C", "D"]);
  assert.deepEqual(seen, [null, "c1", "c2"]);
});

test("a broken cursor can't loop forever", async () => {
  let calls = 0;
  await collectRedeemCodes(async () => {
    calls++;
    return page(["X"], "same");
  });
  assert.ok(calls <= 400);
});

test("extra codes skip the primary and duplicates, in batches of 250", () => {
  const codes = ["SAVE", "save", "B", "b", ...Array.from({ length: 300 }, (_, i) => `C${i}`)];
  const batches = extraCodeBatches(codes, "SAVE");
  assert.equal(CODE_BATCH, 250);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 250);
  assert.equal(batches[1].length, 51);
  assert.deepEqual(batches[0][0], { code: "B" });
  assert.equal(batches.flat().some((c) => c.code.toLowerCase() === "save"), false);
  assert.deepEqual(extraCodeBatches(["ONLY"], "ONLY"), []);
});

test("shipping destination: all countries or a list", () => {
  assert.deepEqual(shippingDestinationInput({ __typename: "DiscountCountryAll" }), { all: true });
  assert.deepEqual(shippingDestinationInput({ __typename: "DiscountCountries", countries: ["DE", "AT"] }), {
    countries: { add: ["DE", "AT"] },
  });
  assert.equal(shippingDestinationInput({ __typename: "DiscountCountries", countries: [] }), null);
  assert.equal(shippingDestinationInput(null), null);
});

test("buy X get Y effect: percentage or fixed amount", () => {
  assert.deepEqual(bxgyEffectInput({ __typename: "DiscountPercentage", percentage: 0.5 }), { percentage: 0.5 });
  assert.deepEqual(bxgyEffectInput({ __typename: "DiscountAmount", amount: { amount: "5.0" } }), { amount: "5.0" });
  assert.equal(bxgyEffectInput({ __typename: "Other" }), null);
});
