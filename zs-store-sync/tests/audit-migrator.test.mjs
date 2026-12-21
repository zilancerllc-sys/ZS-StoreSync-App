import { test } from "node:test";
import assert from "node:assert/strict";
import {
  metafieldErrorIndex,
  metafieldErrorIndexes,
  keepGoodMetafields,
  mentionsMetafields,
} from "../app/lib/metafield-errors.js";
import { addressKey, missingAddresses, defaultAddressIndex, addressIsEmpty } from "../app/lib/address-diff.js";
import { automaticDiscountDecision } from "../app/lib/discount-dedupe.js";
import { isSalesChannelPublication } from "../app/lib/publication-filter.js";

const mf = (k) => ({ namespace: "custom", key: k, type: "single_line_text_field", value: k });

test("metafield error index: top-level and nested paths", () => {
  assert.equal(metafieldErrorIndex({ field: ["metafields", "3", "value"] }), 3);
  assert.equal(metafieldErrorIndex({ field: ["product", "metafields", "0", "type"] }), 0);
  assert.equal(metafieldErrorIndex({ field: ["title"] }), null);
  assert.equal(metafieldErrorIndex({ field: null }), null);
  assert.equal(metafieldErrorIndex({}), null);
});

test("metafield error indexes: located only when every error names an entry", () => {
  const a = metafieldErrorIndexes([{ field: ["metafields", "1", "value"] }, { field: ["metafields", "4", "value"] }]);
  assert.deepEqual([...a.indexes].sort(), [1, 4]);
  assert.equal(a.located, true);
  const b = metafieldErrorIndexes([{ field: ["metafields", "1", "value"] }, { field: ["handle"] }]);
  assert.equal(b.located, false);
  assert.equal(metafieldErrorIndexes([]).located, false);
});

test("keepGoodMetafields drops only the offending entries", () => {
  const list = [mf("a"), mf("b"), mf("c")];
  const kept = keepGoodMetafields(list, [{ field: ["metafields", "1", "value"], message: "bad" }]);
  assert.deepEqual(kept.map((m) => m.key), ["a", "c"]);
  // not pinned to an entry: no partial retry
  assert.equal(keepGoodMetafields(list, [{ field: ["title"], message: "x" }]), null);
  // index past the list: don't trust it
  assert.equal(keepGoodMetafields(list, [{ field: ["metafields", "7", "value"] }]), null);
  // every entry bad → empty list (caller sends none)
  assert.deepEqual(keepGoodMetafields([mf("a")], [{ field: ["metafields", "0", "value"] }]), []);
  assert.equal(keepGoodMetafields([], [{ field: ["metafields", "0"] }]), null);
});

test("mentionsMetafields: by path or by message", () => {
  assert.equal(mentionsMetafields([{ field: ["variants", "0", "metafields", "2", "value"] }]), true);
  assert.equal(mentionsMetafields([{ field: ["variants", "0"], message: "Metafield value is invalid" }]), true);
  assert.equal(mentionsMetafields([{ field: ["variants", "0", "price"], message: "Price must be positive" }]), false);
});

test("address diff: normalised street/city/zip/country", () => {
  const a = { address1: "12 Main St.", city: "Berlin", zip: "10115", countryCode: "DE" };
  const b = { address1: "12 main st", city: " BERLIN ", zip: "10115", countryCodeV2: "de" };
  assert.equal(addressKey(a), addressKey(b));
  const other = { address1: "1 Other Rd", city: "Berlin", zip: "10117", countryCode: "DE" };
  assert.deepEqual(missingAddresses([a, other], [b]), [other]);
  // duplicates on the source are added once
  assert.deepEqual(missingAddresses([other, { ...other }], []), [other]);
  // empty addresses are never sent
  assert.equal(addressIsEmpty({ firstName: "Ann" }), true);
  assert.deepEqual(missingAddresses([{ firstName: "Ann" }], []), []);
  assert.deepEqual(missingAddresses(null, null), []);
});

test("default address: the source default, else the first", () => {
  const a = { address1: "A", city: "X", zip: "1", countryCode: "US" };
  const b = { address1: "B", city: "Y", zip: "2", countryCode: "US" };
  assert.equal(defaultAddressIndex([a, b], { address1: "B", city: "Y", zip: "2", countryCodeV2: "US" }), 1);
  assert.equal(defaultAddressIndex([a, b], null), 0);
  assert.equal(defaultAddressIndex([], a), -1);
});

test("automatic discount dedupe: only titles that were here before the run", () => {
  const before = new Set(["Summer"]);
  assert.equal(automaticDiscountDecision(before, "Summer"), "skip");
  // a second source discount with a title created in this run is still made
  assert.equal(automaticDiscountDecision(before, "Winter"), "create");
  assert.equal(automaticDiscountDecision(before, "Winter"), "create");
  // target list unreadable: don't create (would duplicate on every re-run)
  assert.equal(automaticDiscountDecision(null, "Summer"), "unknown");
});

test("channel mirroring ignores market and B2B catalog publications", () => {
  assert.equal(isSalesChannelPublication({ id: "1", name: "Online Store", catalog: { __typename: "AppCatalog" } }), true);
  assert.equal(isSalesChannelPublication({ id: "2", name: "Shop", catalog: null }), true);
  assert.equal(isSalesChannelPublication({ id: "3", name: "Germany", catalog: { __typename: "MarketCatalog" } }), false);
  assert.equal(isSalesChannelPublication({ id: "4", name: "Acme", catalog: { __typename: "CompanyLocationCatalog" } }), false);
  assert.equal(isSalesChannelPublication({ name: "no id" }), false);
});

import { updateIsBilled } from "../app/lib/sync-billing.js";
test("stock/translation updates: free in a sync, billed in a migrate run", () => {
  assert.equal(updateIsBilled("sync"), false);
  assert.equal(updateIsBilled("migrate"), true);
});
