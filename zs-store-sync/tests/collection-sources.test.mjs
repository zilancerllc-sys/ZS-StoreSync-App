import { test } from "node:test";
import assert from "node:assert/strict";
import { sourcesFromRuleSet } from "../app/lib/collection-sources.js";

const shop = { currencyCode: "GBP", weightUnit: "GRAMS" };
const conds = (rules, any = false) =>
  sourcesFromRuleSet({ appliedDisjunctively: any, rules }, "C", shop).sources[0].source.inclusion;

test("EQUALS conditions use matchType ANY (Shopify rejects ALL with equals)", () => {
  const inc = conds([
    { column: "PRODUCT_CATEGORY_ID_WITH_DESCENDANTS", relation: "EQUALS", condition: "aa-6-8" },
    { column: "TYPE", relation: "EQUALS", condition: "Rings" },
    { column: "VENDOR", relation: "EQUALS", condition: "Acme" },
  ]);
  assert.equal(inc.matchType, "ALL");
  assert.equal(inc.conditions[0].productCategory.matchType, "ANY");
  assert.equal(inc.conditions[1].productType.matchType, "ANY");
  assert.equal(inc.conditions[2].productVendor.matchType, "ANY");
});

test("other relations keep matchType ALL", () => {
  const inc = conds([
    { column: "TITLE", relation: "CONTAINS", condition: "diamond" },
    { column: "PRODUCT_CATEGORY_ID", relation: "NOT_EQUALS", condition: "aa-6" },
    { column: "TAG", relation: "EQUALS", condition: "lab" },
  ], true);
  assert.equal(inc.matchType, "ANY");
  assert.equal(inc.conditions[0].productTitle.matchType, "ALL");
  assert.equal(inc.conditions[1].productCategory.matchType, "ALL");
  assert.equal(inc.conditions[2].productTag.relation, "TAGGED_WITH");
});
