// app/lib/sync-unchanged.js
// Sync of an item that is already on this store: is everything we would send
// already the same here? Then the update is skipped and counted unchanged
// instead of "↻ Updated" (and no backup is taken of an unchanged item).
//
// Conservative by design: only fields this module knows how to compare are
// compared, and any other field in the input, or a value it can't read here (a
// metafield past the page read), counts as changed — the item is then
// updated as before. A field the input leaves out (undefined) isn't sent, so
// it isn't compared.

// null, undefined and "" are the same (an unset field); everything else
// compares exactly: text and HTML are not trimmed or reformatted.
const blank = (v) => v === undefined || v === null || v === "";

function sameScalar(a, b) {
  if (blank(a) && blank(b)) return true;
  if (blank(a) || blank(b)) return false;
  if (typeof a === "boolean" || typeof b === "boolean") return Boolean(a) === Boolean(b);
  return String(a) === String(b);
}

function sameBool(a, b) {
  return Boolean(a) === Boolean(b);
}

function sameTags(a, b) {
  const set = (v) =>
    [...new Set((Array.isArray(v) ? v : String(v || "").split(",")).map((t) => String(t).trim()).filter(Boolean))]
      .sort()
      .join("\u0000");
  return set(a) === set(b);
}

function sameTime(a, b) {
  if (blank(a) && blank(b)) return true;
  if (blank(a) || blank(b)) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && ta === tb;
}

// { title, description } we send vs this store's seo
function sameSeo(want, have) {
  for (const [k, v] of Object.entries(want || {})) {
    if (v === undefined) continue;
    if (!sameScalar(v, have?.[k])) return false;
  }
  return true;
}

// JSON-valued metafield types: compared as JSON with keys in one order
// (Shopify may store the same object with its keys reordered). Every other
// type compares as the exact string. Measurements (dimension, volume, weight),
// rating and link are JSON objects too.
const JSON_TYPE = /^(json|rich_text_field|money|dimension|volume|weight|rating|link|list\.)/;
export const isJsonMetafieldType = (type) => JSON_TYPE.test(String(type || ""));

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  }
  return v;
}

export function sameMetafieldValue(a, b, type) {
  if (sameScalar(a, b)) return true;
  if (!isJsonMetafieldType(type)) return false;
  try {
    return JSON.stringify(canonical(JSON.parse(a))) === JSON.stringify(canonical(JSON.parse(b)));
  } catch {
    return false;
  }
}

// want: [{ namespace, key, type, value }] we send; have: this store's
// metafields of the item (a key not among them counts as changed, also one
// past the page that was read).
export function sameMetafields(want, have) {
  const list = want || [];
  if (!list.length) return true;
  const byKey = new Map((have || []).map((m) => [`${m.namespace}.${m.key}`, m]));
  for (const m of list) {
    const h = byKey.get(`${m.namespace}.${m.key}`);
    if (!h) return false;
    if (m.type && h.type && m.type !== h.type) return false;
    if (!sameMetafieldValue(m.value, h.value, m.type || h.type)) return false;
  }
  return true;
}

const COMPARE = {
  scalar: (w, h) => sameScalar(w, h),
  bool: (w, h) => sameBool(w, h),
  tags: (w, h) => sameTags(w, h),
  time: (w, h) => sameTime(w, h),
  seo: (w, h) => sameSeo(w, h),
  // { name } we send vs this store's { name }
  author: (w, h) => sameScalar(w?.name, h?.name),
};

// The fields each kind of item may send, and how they compare. "metafields"
// is compared with have.metafields.
export const PRODUCT_FIELDS = {
  title: "scalar",
  handle: "scalar",
  descriptionHtml: "scalar",
  vendor: "scalar",
  productType: "scalar",
  category: "scalar", // taxonomy id; have.category is its id
  tags: "tags",
  status: "scalar",
  templateSuffix: "scalar",
  requiresSellingPlan: "bool",
  seo: "seo",
  metafields: "metafields",
};

export const COLLECTION_FIELDS = {
  title: "scalar",
  handle: "scalar",
  descriptionHtml: "scalar",
  templateSuffix: "scalar",
  sortOrder: "scalar",
  seo: "seo",
  metafields: "metafields",
};

export const ARTICLE_FIELDS = {
  title: "scalar",
  handle: "scalar",
  body: "scalar",
  summary: "scalar",
  tags: "tags",
  isPublished: "bool",
  templateSuffix: "scalar",
  publishDate: "time", // have.publishDate: the article's publishedAt
  author: "author",
  metafields: "metafields",
};

export const BLOG_FIELDS = {
  title: "scalar",
  commentPolicy: "scalar",
  templateSuffix: "scalar",
  metafields: "metafields",
};

// want: the input we would send (its "id" is ignored); have: this store's
// values; fields: one of the tables above. → true only when every field we
// would send already has that value here. have.metafields: metafieldsOf().
export function inputUnchanged(want, have, fields) {
  if (!want || !have) return false;
  for (const [k, v] of Object.entries(want)) {
    if (k === "id" || v === undefined) continue;
    const kind = fields[k];
    if (!kind) return false; // a field we can't compare: update as before
    if (kind === "metafields") {
      if (!sameMetafields(v, have.metafields)) return false;
      continue;
    }
    if (!COMPARE[kind](v, have[k])) return false;
  }
  return true;
}

// A metafields(first: 250) connection read from this store → the list
// inputUnchanged compares with.
export function metafieldsOf(conn) {
  return conn?.nodes || [];
}
