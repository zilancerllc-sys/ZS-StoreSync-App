import { test } from "node:test";
import assert from "node:assert/strict";
import { variantSellingFields } from "../app/lib/variant-selling.js";

test("a service variant keeps untracked stock, no shipping and its sell policy", () => {
  const { variant, inventoryItem } = variantSellingFields({
    taxable: false,
    inventoryPolicy: "CONTINUE",
    inventoryItem: { tracked: false, requiresShipping: false, unitCost: null },
  });
  assert.deepEqual(variant, { taxable: false, inventoryPolicy: "CONTINUE" });
  assert.deepEqual(inventoryItem, { tracked: false, requiresShipping: false });
});

test("a physical variant carries origin, HS code and cost", () => {
  const { inventoryItem } = variantSellingFields({
    inventoryItem: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "BD", harmonizedSystemCode: "610910", unitCost: { amount: "7.50" } },
  });
  assert.deepEqual(inventoryItem, { tracked: true, requiresShipping: true, countryCodeOfOrigin: "BD", harmonizedSystemCode: "610910", cost: "7.50" });
});

test("missing source fields add nothing", () => {
  assert.deepEqual(variantSellingFields({}), { variant: {}, inventoryItem: {} });
  assert.deepEqual(variantSellingFields(null), { variant: {}, inventoryItem: {} });
});
