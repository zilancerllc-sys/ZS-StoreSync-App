import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { canAssociateProfileVariants } from "../app/lib/market-shipping-core.js";

const src = fs.readFileSync(new URL("../app/migrator-more.server.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("custom profile: no mapped location with rates → products aren't moved into it", () => {
  const groups = [{ ids: [], zones: [{ name: "Domestic" }] }];
  assert.equal(canAssociateProfileVariants(groups), false);
});

test("custom profile: at least one mapped group with zones → products can be moved", () => {
  const groups = [
    { ids: [], zones: [{ name: "EU" }] },
    { ids: ["gid://shopify/Location/1"], zones: [{ name: "Domestic" }] },
  ];
  assert.equal(canAssociateProfileVariants(groups), true);
});

test("custom profile: a mapped group without zones doesn't count as rates", () => {
  const groups = [
    { ids: ["gid://shopify/Location/1"], zones: [] },
    { ids: [], zones: [{ name: "EU" }] },
  ];
  assert.equal(canAssociateProfileVariants(groups), false);
});

test("custom profile with no rates on the source either is copied as it is", () => {
  assert.equal(canAssociateProfileVariants([]), true);
  assert.equal(canAssociateProfileVariants([{ ids: [], zones: [] }]), true);
});

test("existing custom profile: decided by the target profile's own zones", () => {
  const groups = [{ ids: [], zones: [{ name: "Domestic" }] }];
  assert.equal(canAssociateProfileVariants(groups, [{ zones: [] }]), false);
  assert.equal(canAssociateProfileVariants(groups, [{ zones: [{ name: "Domestic" }] }]), true);
});

test("Shipping: new custom profile is skipped before create when it would have no rates", () => {
  const branch = src.slice(src.indexOf("// a new custom profile"), src.indexOf("M_PROFILE_CREATE, { profile }"));
  assert.match(branch, /if \(!canAssociateProfileVariants\(groups\)\) \{\n\s*counters\.skipped\+\+;/);
});

test("Shipping: existing custom profile gets its products even when zones were added in the same run", () => {
  assert.doesNotMatch(src, /if \(!added && !p\.default\)/);
  assert.match(src, /!canAssociateProfileVariants\(groups, tGroups\)\) \{[\s\S]{0,300}\} else if \(!p\.default\) \{/);
});
