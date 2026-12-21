import { test } from "node:test";
import assert from "node:assert/strict";
import { matchLiveVariants, productSetInput } from "../app/lib/store-backup-core.js";

const opt = (size, color) => [
  { name: "Size", value: size },
  { name: "Color", value: color },
];
const sv = (id, size, color, sku = "", tracked = true) => ({
  id,
  price: "10.00",
  sku,
  selectedOptions: opt(size, color),
  inventoryItem: { tracked },
});
const snap = (variants) => ({
  title: "P",
  handle: "p",
  status: "ACTIVE",
  options: [
    { name: "Size", position: 1, values: ["S", "M"] },
    { name: "Color", position: 2, values: ["Red"] },
  ],
  variants,
});

test("in-place restore maps old variant ids to live ones by options, then SKU", () => {
  const existing = {
    variantIds: new Set(["L1", "L2", "L3"]),
    mediaIds: new Set(),
    variants: [
      { id: "L1", selectedOptions: opt("S", "Red"), sku: "A" },
      { id: "L2", selectedOptions: opt("M", "Red"), sku: "B" },
      { id: "L3", selectedOptions: opt("L", "Blue"), sku: "C" },
    ],
  };
  const m = matchLiveVariants([sv("O1", "S", "Red"), sv("O2", "M", "Red"), sv("O3", "XL", "Green", "C"), sv("O4", "XS", "Red")], existing);
  assert.equal(m.get("O1"), "L1");
  assert.equal(m.get("O2"), "L2");
  assert.equal(m.get("O3"), "L3");
  assert.equal(m.has("O4"), false);
  // ids that are live win, and a live variant is never used twice
  const m2 = matchLiveVariants([sv("X", "S", "Red"), sv("L1", "M", "Red")], existing);
  assert.equal(m2.get("L1"), "L1");
  assert.equal(m2.has("X"), false);
  // no live variant list (other product overwritten): ids only
  assert.equal(matchLiveVariants([sv("O1", "S", "Red")], { variantIds: new Set(["L1"]) }).size, 0);
  assert.equal(matchLiveVariants([sv("O1", "S", "Red")], null).size, 0);
});

test("productSetInput keeps live variant ids and gives stock to new variants only", () => {
  const existing = {
    variantIds: new Set(["L1"]),
    mediaIds: new Set(),
    variants: [{ id: "L1", selectedOptions: opt("S", "Red"), sku: "" }],
  };
  const stock = { O1: { "gid://shopify/Location/1": 5 }, O2: { "gid://shopify/Location/1": 7 } };
  const { input, stock: count } = productSetInput(snap([sv("O1", "S", "Red"), sv("O2", "M", "Red")]), { existing, stock });
  assert.equal(input.variants[0].id, "L1");
  assert.equal(input.variants[0].inventoryQuantities, undefined);
  assert.equal(input.variants[1].id, undefined);
  assert.deepEqual(input.variants[1].inventoryQuantities, [{ locationId: "gid://shopify/Location/1", name: "available", quantity: 7 }]);
  assert.deepEqual(count, { wanted: 1, found: 1 });
});

test("productSetInput reports new tracked variants that got no saved stock", () => {
  const { stock: count } = productSetInput(snap([sv("O1", "S", "Red"), sv("O2", "M", "Red", "", false)]), { stock: {} });
  assert.deepEqual(count, { wanted: 1, found: 0 });
});
