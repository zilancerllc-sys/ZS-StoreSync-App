import { test } from "node:test";
import assert from "node:assert/strict";
import { addressKey, missingAddresses } from "../app/lib/address-diff.js";
import { renamedCopyKey } from "../app/lib/file-renamed-copy.js";
import { accountItemPool, accountItemInput, takeAccountItem } from "../app/lib/menu-account-items.js";

test("address diff: flats in one building are different addresses", () => {
  const a1 = { address1: "1 Main St", address2: "Apt 1", city: "X", zip: "1", countryCode: "US" };
  const a2 = { ...a1, address2: "Apt 2" };
  assert.notEqual(addressKey(a1), addressKey(a2));
  assert.deepEqual(missingAddresses([a1, a2], []), [a1, a2]);
  assert.deepEqual(missingAddresses([a1, a2], [{ ...a1, address2: "apt. 1" }]), [a2]);
});

test("files: an earlier copy Shopify renamed with a UUID is found", () => {
  const meta = new Map([
    ["manual.pdf", { contentType: "FILE", size: 100 }],
    ["manual_0a1b2c3d-1111-2222-3333-444455556666.pdf", { contentType: "FILE", size: 200 }],
  ]);
  assert.equal(renamedCopyKey("manual.pdf", meta, "FILE", 200), "manual_0a1b2c3d-1111-2222-3333-444455556666.pdf");
  assert.equal(renamedCopyKey("manual.pdf", meta, "FILE", 300), null);
  assert.equal(renamedCopyKey("manual.pdf", meta, "FILE", null), null);
  assert.equal(renamedCopyKey("other.pdf", meta, "FILE", 200), null);
  assert.equal(renamedCopyKey("manual.pdf", meta, "VIDEO", 200), null);
  // regex characters in the name are literal
  assert.equal(renamedCopyKey("m.nual.pdf", new Map([["mxnual_0a1b2c3d-1111-2222-3333-444455556666.pdf", { size: 1 }]]), "FILE", 1), null);
});

test("menus: this store's account links replace the source's", () => {
  const target = [
    { title: "Shop", type: "HTTP", url: "/", items: [{ title: "Profile", type: "CUSTOMER_ACCOUNT_PAGE", url: "https://shopify.com/9/account/profile", resourceId: "gid://shopify/CustomerAccountPage/9" }] },
    { title: "Orders", type: "CUSTOMER_ACCOUNT_PAGE", url: "https://shopify.com/9/account/orders", resourceId: "gid://shopify/CustomerAccountPage/8" },
    { title: "Settings", type: "CUSTOMER_ACCOUNT_PAGE", url: "https://shopify.com/9/account/settings" },
  ];
  const pool = accountItemPool(target);
  assert.equal(pool.length, 3);
  const src = { title: "My orders", type: "CUSTOMER_ACCOUNT_PAGE", url: "https://shopify.com/1/account/orders", tags: [] };
  assert.deepEqual(takeAccountItem(pool, src), {
    title: "My orders", type: "CUSTOMER_ACCOUNT_PAGE", tags: [], resourceId: "gid://shopify/CustomerAccountPage/8",
  });
  // by title when the url differs
  assert.equal(takeAccountItem(pool, { title: "profile", url: "https://shopify.com/1/pages/x" })?.resourceId, "gid://shopify/CustomerAccountPage/9");
  assert.equal(takeAccountItem(pool, { title: "Nope", url: "/nope" }), null);
  assert.equal(pool.length, 1);
  assert.deepEqual(accountItemInput(pool[0]), { title: "Settings", type: "CUSTOMER_ACCOUNT_PAGE", tags: [], url: "https://shopify.com/9/account/settings" });
  assert.equal(takeAccountItem(null, src), null);
});
