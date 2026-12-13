import { test } from "node:test";
import assert from "node:assert/strict";
import {
  metaobjectDefinitionExtras,
  metaobjectEntryCapabilities,
  metafieldDefinitionExtras,
} from "../app/lib/definition-input.js";

const def = {
  description: "Store locations",
  displayNameKey: "title",
  access: { storefront: "PUBLIC_READ", customerAccount: "NONE", admin: "PUBLIC_READ_WRITE" },
  capabilities: {
    publishable: { enabled: true },
    translatable: { enabled: true },
    renderable: { enabled: true, data: { metaTitleKey: "title", metaDescriptionKey: "gone" } },
    onlineStore: { enabled: true, data: { urlHandle: "stores", canCreateRedirects: true } },
  },
};

test("metaobject definition keeps access, capabilities and display name", () => {
  const out = metaobjectDefinitionExtras(def, new Set(["title", "body"]));
  assert.deepEqual(out, {
    description: "Store locations",
    displayNameKey: "title",
    access: { storefront: "PUBLIC_READ", customerAccount: "NONE" },
    capabilities: {
      publishable: { enabled: true },
      translatable: { enabled: true },
      renderable: { enabled: true, data: { metaTitleKey: "title" } },
      onlineStore: { enabled: true, data: { urlHandle: "stores", createRedirects: true } },
    },
  });
});

test("display name is dropped when its field is not copied", () => {
  const out = metaobjectDefinitionExtras(def, new Set(["body"]));
  assert.equal(out.displayNameKey, undefined);
  assert.equal(out.capabilities.renderable.data, undefined);
});

test("entry status and template only for switched-on capabilities", () => {
  const entry = { capabilities: { publishable: { status: "DRAFT" }, onlineStore: { templateSuffix: "alt" } } };
  assert.deepEqual(metaobjectEntryCapabilities(entry, def), {
    publishable: { status: "DRAFT" },
    onlineStore: { templateSuffix: "alt" },
  });
  assert.equal(metaobjectEntryCapabilities(entry, { capabilities: {} }), null);
});

test("metafield definition sends only enabled capabilities", () => {
  const out = metafieldDefinitionExtras({
    access: { storefront: "PUBLIC_READ", customerAccount: "READ", admin: "PUBLIC_READ" },
    capabilities: {
      adminFilterable: { enabled: true },
      smartCollectionCondition: { enabled: false },
      uniqueValues: { enabled: true },
    },
  });
  assert.deepEqual(out, {
    access: { storefront: "PUBLIC_READ", customerAccount: "READ" },
    capabilities: { adminFilterable: { enabled: true }, uniqueValues: { enabled: true } },
  });
  assert.deepEqual(metafieldDefinitionExtras({}), {});
});
