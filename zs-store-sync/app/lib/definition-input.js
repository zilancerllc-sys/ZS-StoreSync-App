// app/lib/definition-input.js
// The settings of a metaobject / metafield definition beyond its fields:
// storefront and customer-account access, capabilities (publishable,
// translatable, web pages, SEO, filterable, smart-collection condition, unique
// values) and the display name field. Without them a copied definition was
// "admin only": entries didn't show on the storefront, had no web pages and
// couldn't be translated or used in a smart collection. Pure, for tests.
//
// Admin access is left to Shopify's default: the values a source reports for
// app-owned types (PUBLIC_READ…) aren't accepted for merchant definitions.

function accessInput(access) {
  const out = {};
  if (access?.storefront) out.storefront = access.storefront;
  if (access?.customerAccount) out.customerAccount = access.customerAccount;
  return Object.keys(out).length ? out : null;
}

// def: source MetaobjectDefinition; keys: field keys that are being created
// (a key left out of the copy can't be the display name or SEO field).
export function metaobjectDefinitionExtras(def, keys) {
  const has = (k) => !!k && keys.has(k);
  const out = {};
  if (def.description) out.description = def.description;
  if (has(def.displayNameKey)) out.displayNameKey = def.displayNameKey;
  const access = accessInput(def.access);
  if (access) out.access = access;

  const c = def.capabilities || {};
  const caps = {};
  if (c.publishable?.enabled) caps.publishable = { enabled: true };
  if (c.translatable?.enabled) caps.translatable = { enabled: true };
  if (c.renderable?.enabled) {
    const data = {};
    if (has(c.renderable.data?.metaTitleKey)) data.metaTitleKey = c.renderable.data.metaTitleKey;
    if (has(c.renderable.data?.metaDescriptionKey)) data.metaDescriptionKey = c.renderable.data.metaDescriptionKey;
    caps.renderable = { enabled: true, ...(Object.keys(data).length ? { data } : {}) };
  }
  if (c.onlineStore?.enabled && c.onlineStore.data?.urlHandle) {
    caps.onlineStore = {
      enabled: true,
      data: {
        urlHandle: c.onlineStore.data.urlHandle,
        createRedirects: !!c.onlineStore.data.canCreateRedirects,
      },
    };
  }
  if (Object.keys(caps).length) out.capabilities = caps;
  return out;
}

// One entry's status (active / draft) and web page template, for the
// capabilities its definition has switched on. → MetaobjectCapabilityDataInput|null
export function metaobjectEntryCapabilities(entry, def) {
  const c = def?.capabilities || {};
  const out = {};
  const status = entry?.capabilities?.publishable?.status;
  if (c.publishable?.enabled && status) out.publishable = { status };
  const suffix = entry?.capabilities?.onlineStore?.templateSuffix;
  if (c.onlineStore?.enabled && suffix) out.onlineStore = { templateSuffix: suffix };
  return Object.keys(out).length ? out : null;
}

// d: source MetafieldDefinition → { access?, capabilities? } for
// MetafieldDefinitionInput. Only switched-on capabilities are sent.
export function metafieldDefinitionExtras(d) {
  const out = {};
  const access = accessInput(d.access);
  if (access) out.access = access;
  const caps = {};
  for (const k of ["adminFilterable", "smartCollectionCondition", "uniqueValues"]) {
    if (d.capabilities?.[k]?.enabled) caps[k] = { enabled: true };
  }
  if (Object.keys(caps).length) out.capabilities = caps;
  return out;
}
