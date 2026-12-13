// app/lib/collection-sources.js
// Turns a smart collection's legacy `ruleSet` (still readable, deprecated) into
// the `sources` input that collectionCreate / collectionUpdate take from Admin
// API 2026-07 on. One rule becomes one inclusion condition; the rule set's
// any/all flag becomes the inclusion matchType.
//
// A rule with no equivalent can't just be dropped: on an "all" collection that
// widens it, on an "any" collection it narrows it. The whole collection is
// skipped instead, with the reason.

const TEXT_RELATIONS = {
  EQUALS: "EQUALS",
  NOT_EQUALS: "NOT_EQUALS",
  CONTAINS: "CONTAINS",
  NOT_CONTAINS: "DOES_NOT_CONTAIN",
  STARTS_WITH: "STARTS_WITH",
  ENDS_WITH: "ENDS_WITH",
};
const TAG_RELATIONS = { EQUALS: "TAGGED_WITH", NOT_EQUALS: "NOT_TAGGED_WITH" };
const NUMBER_RELATIONS = ["EQUALS", "NOT_EQUALS", "GREATER_THAN", "LESS_THAN"];
const INVENTORY_RELATIONS = ["EQUALS", "GREATER_THAN", "LESS_THAN"];

const TEXT_FIELDS = {
  TITLE: "productTitle",
  TYPE: "productType",
  VENDOR: "productVendor",
  VARIANT_TITLE: "variantTitle",
};

// Each condition carries its own matchType over its `values`. We always send
// one value, so ANY and ALL mean the same thing, but Shopify rejects ALL when
// the relation is EQUALS ("Match type must be ANY when relation is equals"),
// which made category / title / type / vendor "equals" collections fail.
function valuesMatchType(relation) {
  return relation === "EQUALS" ? "ANY" : "ALL";
}

function categoryGid(value) {
  const v = String(value);
  return v.startsWith("gid://") ? v : `gid://shopify/TaxonomyCategory/${v}`;
}

// → { condition } or { error }
function ruleToCondition(rule, shop) {
  const { column, relation, condition } = rule;
  const values = [String(condition)];

  if (column === "TAG") {
    const r = TAG_RELATIONS[relation];
    return r
      ? { condition: { productTag: { relation: r, values, matchType: "ALL" } } }
      : null;
  }
  if (TEXT_FIELDS[column]) {
    const r = TEXT_RELATIONS[relation];
    if (!r) return null;
    return {
      condition: { [TEXT_FIELDS[column]]: { relation: r, values, matchType: valuesMatchType(r) } },
    };
  }
  if (column === "PRODUCT_CATEGORY_ID" || column === "PRODUCT_CATEGORY_ID_WITH_DESCENDANTS") {
    if (relation !== "EQUALS" && relation !== "NOT_EQUALS") return null;
    return {
      condition: {
        productCategory: {
          relation,
          values: [
            {
              categoryId: categoryGid(condition),
              includeDescendants: column === "PRODUCT_CATEGORY_ID_WITH_DESCENDANTS",
            },
          ],
          matchType: valuesMatchType(relation),
        },
      },
    };
  }
  if (column === "VARIANT_PRICE" || column === "VARIANT_COMPARE_AT_PRICE") {
    const field = column === "VARIANT_PRICE" ? "variantPrice" : "variantCompareAtPrice";
    if (column === "VARIANT_COMPARE_AT_PRICE" && (relation === "IS_SET" || relation === "IS_NOT_SET")) {
      return { condition: { [field]: { relation } } };
    }
    if (!NUMBER_RELATIONS.includes(relation)) return null;
    return {
      condition: {
        [field]: {
          relation,
          value: { amount: String(condition), currencyCode: shop.currencyCode },
        },
      },
    };
  }
  if (column === "VARIANT_WEIGHT") {
    if (!NUMBER_RELATIONS.includes(relation)) return null;
    return {
      condition: {
        variantWeight: {
          relation,
          value: { value: Number(condition), unit: shop.weightUnit },
        },
      },
    };
  }
  if (column === "VARIANT_INVENTORY") {
    if (!INVENTORY_RELATIONS.includes(relation)) return null;
    return {
      condition: {
        variantInventory: { relation, value: Math.trunc(Number(condition)) },
      },
    };
  }
  if (column === "PRODUCT_METAFIELD_DEFINITION" || column === "VARIANT_METAFIELD_DEFINITION") {
    return metafieldCondition(rule, shop);
  }
  return null;
}

// "PRODUCT|custom.material" — the key a target definition id is looked up by
export function metafieldDefinitionKey(def) {
  return `${def?.ownerType}|${def?.namespace}.${def?.key}`;
}

const NUMBER_MF_RELATIONS = ["EQUALS", "GREATER_THAN", "LESS_THAN"];

// A metafield rule points at the SOURCE store's definition; the condition
// needs this store's definition of the same owner/namespace/key
// (shop.metafieldDefinitionIds) and, for a metaobject value, this store's
// metaobject (shop.metaobjectIds: source gid → target gid).
function metafieldCondition(rule, shop) {
  const def = rule.conditionObject?.metafieldDefinition;
  const definitionId = def && shop.metafieldDefinitionIds?.get(metafieldDefinitionKey(def));
  if (!definitionId) return null;
  const type = def.type?.name || "";
  const { relation, condition } = rule;
  const value = String(condition);
  if (type === "boolean") {
    if (relation !== "EQUALS") return null;
    return { condition: { metafieldBoolean: { definitionId, relation, value: value === "true" } } };
  }
  if (type === "number_integer" || type === "number_decimal") {
    if (!NUMBER_MF_RELATIONS.includes(relation)) return null;
    const field = type === "number_integer" ? "metafieldInt" : "metafieldDecimal";
    return { condition: { [field]: { definitionId, relation, value } } };
  }
  if (type === "single_line_text_field") {
    if (relation !== "EQUALS") return null;
    return { condition: { metafieldString: { definitionId, relation, values: [value], matchType: "ANY" } } };
  }
  if (type === "list.single_line_text_field") {
    if (relation !== "EQUALS") return null;
    return {
      condition: { metafieldStringList: { definitionId, relation: "INCLUDES", values: [value], matchType: "ANY" } },
    };
  }
  if (type === "metaobject_reference" || type === "list.metaobject_reference") {
    const target = shop.metaobjectIds?.get(value);
    if (relation !== "EQUALS" || !target) return null;
    return type === "metaobject_reference"
      ? { condition: { metafieldMetaobject: { definitionId, relation, value: target } } }
      : {
          condition: {
            metafieldMetaobjectList: { definitionId, relation: "INCLUDES", values: [target], matchType: "ANY" },
          },
        };
  }
  return null;
}

// Why a rule can't be carried over, in words a merchant understands.
function skipReason(rule) {
  if (rule.column === "IS_PRICE_REDUCED") {
    return `its rule "price is reduced" has no equivalent in Shopify's collection API yet`;
  }
  if (rule.column === "PRODUCT_METAFIELD_DEFINITION" || rule.column === "VARIANT_METAFIELD_DEFINITION") {
    const d = rule.conditionObject?.metafieldDefinition;
    const name = d ? `${d.namespace}.${d.key}` : "a metafield";
    return `its rule on ${name} needs the same metafield definition (and any metaobject it names) on this store — copy Metafields and Metaobjects first, or recreate it by hand`;
  }
  return `its rule "${rule.column} ${rule.relation} ${rule.condition}" has no equivalent in the new collection API`;
}

// Product-status conditions only exist in the new `sources` API (the old rule
// set can't express them), so they are read from there and added.
export function statusConditionsFromSources(sources) {
  const out = [];
  for (const s of sources || []) {
    for (const c of s?.inclusion?.conditions || []) {
      if (c?.__typename === "CollectionSourceInclusionConditionProductStatus" && c.values?.length) {
        out.push({
          productStatus: { relation: c.relation, values: [...c.values], matchType: c.matchType || "ANY" },
        });
      }
    }
  }
  return out;
}

// shop: { currencyCode, weightUnit } of the store the rules came from, plus
// metafieldDefinitionIds / metaobjectIds for metafield rules (see above).
// extra: conditions read from the source's `sources` (product status).
// → { sources: [CollectionCreateSourceTargetInput] } or { skip: reason }
export function sourcesFromRuleSet(ruleSet, title, shop, extra = []) {
  const conditions = [];
  for (const rule of ruleSet.rules || []) {
    const out = ruleToCondition(rule, shop);
    if (!out) {
      return { skip: skipReason(rule) };
    }
    conditions.push(out.condition);
  }
  conditions.push(...extra);
  return {
    sources: [
      {
        source: {
          title,
          inclusion: {
            matchType: ruleSet.appliedDisjunctively ? "ANY" : "ALL",
            conditions,
            selections: [],
          },
        },
      },
    ],
  };
}
