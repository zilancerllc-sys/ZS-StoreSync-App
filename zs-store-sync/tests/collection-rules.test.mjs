import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sourcesFromRuleSet,
  metafieldDefinitionKey,
  statusConditionsFromSources,
} from "../app/lib/collection-sources.js";

const def = (type, ownerType = "PRODUCT") => ({ namespace: "custom", key: "k", ownerType, type: { name: type } });
const rule = (type, condition, relation = "EQUALS", column = "PRODUCT_METAFIELD_DEFINITION") => ({
  column,
  relation,
  condition,
  conditionObject: { metafieldDefinition: def(type, column === "VARIANT_METAFIELD_DEFINITION" ? "PRODUCTVARIANT" : "PRODUCT") },
});
const shop = {
  currencyCode: "USD",
  weightUnit: "KILOGRAMS",
  metafieldDefinitionIds: new Map([
    ["PRODUCT|custom.k", "gid://shopify/MetafieldDefinition/1"],
    ["PRODUCTVARIANT|custom.k", "gid://shopify/MetafieldDefinition/2"],
  ]),
  metaobjectIds: new Map([["gid://shopify/Metaobject/10", "gid://shopify/Metaobject/99"]]),
};
const one = (r, s = shop) => {
  const out = sourcesFromRuleSet({ appliedDisjunctively: false, rules: [r] }, "C", s);
  return out.skip ? out : out.sources[0].source.inclusion.conditions[0];
};

test("definition key", () => {
  assert.equal(metafieldDefinitionKey(def("boolean")), "PRODUCT|custom.k");
});

test("metafield rules become typed conditions on this store's definition", () => {
  assert.deepEqual(one(rule("boolean", "true")), {
    metafieldBoolean: { definitionId: "gid://shopify/MetafieldDefinition/1", relation: "EQUALS", value: true },
  });
  assert.deepEqual(one(rule("number_integer", "5", "GREATER_THAN")), {
    metafieldInt: { definitionId: "gid://shopify/MetafieldDefinition/1", relation: "GREATER_THAN", value: "5" },
  });
  assert.deepEqual(one(rule("number_decimal", "2.5", "LESS_THAN", "VARIANT_METAFIELD_DEFINITION")), {
    metafieldDecimal: { definitionId: "gid://shopify/MetafieldDefinition/2", relation: "LESS_THAN", value: "2.5" },
  });
  assert.deepEqual(one(rule("single_line_text_field", "cotton")), {
    metafieldString: { definitionId: "gid://shopify/MetafieldDefinition/1", relation: "EQUALS", values: ["cotton"], matchType: "ANY" },
  });
  assert.deepEqual(one(rule("list.single_line_text_field", "red")), {
    metafieldStringList: { definitionId: "gid://shopify/MetafieldDefinition/1", relation: "INCLUDES", values: ["red"], matchType: "ANY" },
  });
  assert.deepEqual(one(rule("metaobject_reference", "gid://shopify/Metaobject/10")), {
    metafieldMetaobject: { definitionId: "gid://shopify/MetafieldDefinition/1", relation: "EQUALS", value: "gid://shopify/Metaobject/99" },
  });
});

test("unresolvable metafield rules skip the collection with a reason", () => {
  const noDef = one(rule("boolean", "true"), { ...shop, metafieldDefinitionIds: new Map() });
  assert.match(noDef.skip, /custom\.k/);
  const noObj = one(rule("metaobject_reference", "gid://shopify/Metaobject/11"));
  assert.ok(noObj.skip);
});

test("price-is-reduced is reported, not silently dropped", () => {
  const out = one({ column: "IS_PRICE_REDUCED", relation: "IS_SET", condition: "" });
  assert.match(out.skip, /price is reduced/);
});

test("product status conditions come from the new sources API", () => {
  const extra = statusConditionsFromSources([
    { inclusion: { conditions: [
      { __typename: "CollectionSourceInclusionConditionProductTag" },
      { __typename: "CollectionSourceInclusionConditionProductStatus", relation: "EQUALS", values: ["ACTIVE"], matchType: "ANY" },
    ] } },
    {},
  ]);
  assert.deepEqual(extra, [{ productStatus: { relation: "EQUALS", values: ["ACTIVE"], matchType: "ANY" } }]);
  const built = sourcesFromRuleSet(
    { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "x" }] },
    "C",
    shop,
    extra,
  );
  assert.equal(built.sources[0].source.inclusion.conditions.length, 2);
  assert.deepEqual(built.sources[0].source.inclusion.conditions[1], extra[0]);
});
