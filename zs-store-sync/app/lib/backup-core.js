// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — backup before sync: snapshots, diffs, restore inputs
//
//  A sync overwrites items that already exist on this store. Before it does, the
//  fields it is about to write are read from this store and kept (compressed)
//  for 30 days, so the run can be put back with one click. Pure apart from
//  zlib; the database side is backup.server.js.
//
//  Only what a sync writes is kept, and only when it would actually change:
//    product    title, handle, description, vendor, type, tags, status,
//               template, SEO, category, requires-selling-plan, the metafields
//               the sync writes, and every variant's price, compare-at, SKU,
//               barcode, weight, taxable, oversell policy, stock tracking,
//               requires-shipping, country of origin, HS code, cost and the
//               variant metafields the sync writes
//    collection title, handle, description, template, SEO, image, sort
//               order, the metafields the sync writes, smart-collection
//               rules (with the metafield definition a rule is on) and
//               product-status conditions
//    page       title, handle, body, published, template, the metafields the
//               sync writes
// ═════════════════════════════════════════════════════════════════════════════
import { Buffer } from "node:buffer";
import { deflateSync, inflateSync } from "node:zlib";
import { statusConditionsFromSources } from "./collection-sources.js";
import { sameFileName } from "./media-plan.js";

export const BACKUP_DAYS = 30;
export const BACKUP_MAX_ROWS_PER_SHOP = 20000;

export function encodeSnapshot(obj) {
  return deflateSync(Buffer.from(JSON.stringify(obj), "utf8"));
}

export function decodeSnapshot(buf) {
  return JSON.parse(inflateSync(Buffer.from(buf)).toString("utf8"));
}

const mfKey = (m) => `${m.namespace}.${m.key}`;

// metafields the sync is about to write → current values on this store.
// A key that isn't set on this store is recorded as absent, so restore can
// remove the value the sync added.
export function metafieldBefore(written = [], current = []) {
  const cur = new Map((current || []).map((m) => [mfKey(m), m]));
  return (written || []).map((m) => {
    const c = cur.get(mfKey(m));
    return c
      ? { namespace: m.namespace, key: m.key, type: c.type || m.type, value: c.value }
      : { namespace: m.namespace, key: m.key, absent: true };
  });
}

function metafieldsDiffer(written = [], before = []) {
  const b = new Map(before.map((m) => [mfKey(m), m]));
  return written.some((m) => {
    const was = b.get(mfKey(m));
    return !was || was.absent || String(was.value) !== String(m.value);
  });
}

const norm = (v) => (v == null ? "" : String(v));
const sortedTags = (t) => [...(t || [])].map(String).sort().join("\u0001");
const money = (v) => (v == null || v === "" ? "" : Number(v).toFixed(2));

// target product (as read by Q_BACKUP_PRODUCT) + metafields the sync writes
export function productSnapshot(tp, writtenMetafields, variantMetafieldKeys = []) {
  return {
    title: tp.title,
    handle: tp.handle,
    descriptionHtml: tp.descriptionHtml,
    vendor: tp.vendor,
    productType: tp.productType,
    tags: tp.tags || [],
    status: tp.status,
    templateSuffix: tp.templateSuffix || null,
    seo: { title: tp.seo?.title || null, description: tp.seo?.description || null },
    category: tp.category?.id || null,
    requiresSellingPlan: !!tp.requiresSellingPlan,
    metafields: metafieldBefore(writtenMetafields, (tp.metafields?.edges || []).map((e) => e.node)),
    variants: (tp.variants?.edges || []).map(({ node: v }) => ({
      id: v.id,
      price: v.price,
      compareAtPrice: v.compareAtPrice ?? null,
      sku: v.sku || "",
      barcode: v.barcode || "",
      weight: v.inventoryItem?.measurement?.weight || null,
      taxable: v.taxable ?? null,
      inventoryPolicy: v.inventoryPolicy ?? null,
      tracked: v.inventoryItem?.tracked ?? null,
      requiresShipping: v.inventoryItem?.requiresShipping ?? null,
      countryCodeOfOrigin: v.inventoryItem?.countryCodeOfOrigin ?? null,
      harmonizedSystemCode: v.inventoryItem?.harmonizedSystemCode ?? null,
      cost: v.inventoryItem?.unitCost?.amount ?? null,
      // only the keys the sync writes on variants (variantMetafieldKeys)
      metafields: metafieldBefore(
        (variantMetafieldKeys || []).map((k) => ({ namespace: k.split(".")[0], key: k.split(".").slice(1).join(".") })),
        (v.metafields?.edges || []).map((e) => e.node),
      ),
    })),
  };
}

// The variant fields a sync sends besides price/SKU/barcode, compared one by
// one; a field the sync doesn't send (undefined) can't change.
const VARIANT_EXTRA = [
  "taxable",
  "inventoryPolicy",
  "tracked",
  "requiresShipping",
  "countryCodeOfOrigin",
  "harmonizedSystemCode",
];

function variantMatches(f, v) {
  if (f.price !== undefined && money(f.price) !== money(v.price)) return false;
  if (f.compareAtPrice !== undefined && money(f.compareAtPrice) !== money(v.compareAtPrice)) return false;
  if (norm(f.sku) !== norm(v.sku)) return false;
  if (norm(f.barcode) !== norm(v.barcode)) return false;
  for (const k of VARIANT_EXTRA) {
    if (f[k] !== undefined && v[k] !== undefined && norm(f[k]) !== norm(v[k])) return false;
  }
  if (f.cost !== undefined && v.cost !== undefined && money(f.cost) !== money(v.cost)) return false;
  if (f.metafields?.length && metafieldsDiffer(f.metafields, v.metafields || [])) return false;
  return true;
}

// Would the sync change anything? `input` is the productUpdate input, and
// `variantFields` the price/SKU/barcode each source variant will be written
// with (after price rules). Over-reporting only costs a little storage;
// under-reporting would lose a backup, so any doubt counts as a change.
export function productWouldChange(snap, input, variantFields = []) {
  const coreFields = ["title", "handle", "descriptionHtml", "vendor", "productType", "status"];
  for (const f of coreFields) {
    if (input[f] !== undefined && norm(input[f]) !== norm(snap[f])) return true;
  }
  if (input.templateSuffix !== undefined && norm(input.templateSuffix) !== norm(snap.templateSuffix)) return true;
  if (input.tags !== undefined && sortedTags(input.tags) !== sortedTags(snap.tags)) return true;
  if (input.seo) {
    if (input.seo.title !== undefined && norm(input.seo.title) !== norm(snap.seo?.title)) return true;
    if (input.seo.description !== undefined && norm(input.seo.description) !== norm(snap.seo?.description)) return true;
  }
  if (metafieldsDiffer(input.metafields, snap.metafields)) return true;
  if (input.category !== undefined && "category" in snap && norm(input.category) !== norm(snap.category)) return true;
  if (
    input.requiresSellingPlan !== undefined &&
    "requiresSellingPlan" in snap &&
    !!input.requiresSellingPlan !== !!snap.requiresSellingPlan
  ) {
    return true;
  }

  if (variantFields.length !== snap.variants.length) return true;
  // a field the sync won't send can't change: match it against anything
  for (const f of variantFields) {
    if (!snap.variants.some((v) => variantMatches(f, v))) return true;
  }
  return false;
}

export function collectionSnapshot(tc, writtenMetafields) {
  return {
    title: tc.title,
    handle: tc.handle,
    descriptionHtml: tc.descriptionHtml,
    templateSuffix: tc.templateSuffix || null,
    seo: { title: tc.seo?.title || null, description: tc.seo?.description || null },
    image: tc.image?.url ? { src: tc.image.url, altText: tc.image.altText || "" } : null,
    sortOrder: tc.sortOrder || null,
    ruleSet: tc.ruleSet || null,
    statusConditions: statusConditionsFromSources(tc.sources),
    metafields: metafieldBefore(writtenMetafields, (tc.metafields?.edges || []).map((e) => e.node)),
  };
}

// Rules compared by column / relation / value only: a metafield rule points
// at each store's own definition (conditionObject), which always differs
// between the source and this store. A value naming a source metaobject is
// compared as this store's copy of it (metaobjectIds: source gid → this
// store's gid, as the collections step maps it).
const ruleText = (ruleSet, metaobjectIds = null) =>
  JSON.stringify(
    (ruleSet?.rules || []).map((r) => {
      const v = String(r.condition ?? "");
      return [r.column, r.relation, metaobjectIds?.get?.(v) || v];
    }),
  ) + (ruleSet?.rules?.length ? `|${!!ruleSet.appliedDisjunctively}` : "");
const statusText = (conds) =>
  JSON.stringify(
    (conds || [])
      .map((c) => {
        const s = c.productStatus || c;
        return [s.relation, [...(s.values || [])].sort(), s.matchType || "ANY"];
      })
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );

// Two CDN image urls point at the same file: compared by file name, as the
// url's host, path prefix and query string differ between stores and runs.
// a: the source's url, b: this store's. This store's copy may carry exactly
// one "_<uuid>" Shopify added on upload, also after a name already ending in
// a uuid (lib/media-plan.js sameFileName), so such a copy isn't sent again;
// any other name is a different image.
export const imageFileName = (u) => norm(u).split("?")[0].split("/").pop();
export function sameImageFile(a, b) {
  return sameFileName(imageFileName(a), imageFileName(b));
}

// A sync sends a collection's image only when the file or its alt text
// differs from this store's current one (re-sending the same file makes
// Shopify store a new copy each time). target: { url, altText } | null
export function collectionImageNeeded(sourceImage, targetImage) {
  if (!sourceImage?.src) return false;
  if (!targetImage?.url) return true;
  if (!sameImageFile(sourceImage.src, targetImage.url)) return true;
  return norm(sourceImage.altText) !== norm(targetImage.altText);
}

// A sync leaves a redirect alone when this store's one for the same path
// already points where the source's does. existing/source: { path, target }
export function redirectUnchanged(existing, source) {
  if (!existing || !source) return false;
  return norm(existing.target).trim() === norm(source.target).trim();
}

// newStatusConditions: the source's product-status conditions
// (statusConditionsFromSources), or undefined when not known.
// opts.metaobjectIds: Map(source metaobject gid → this store's gid) for rules.
export function collectionWouldChange(snap, input, newRuleSet, newStatusConditions, { metaobjectIds = null } = {}) {
  for (const f of ["title", "handle", "descriptionHtml"]) {
    if (input[f] !== undefined && norm(input[f]) !== norm(snap[f])) return true;
  }
  if (norm(input.templateSuffix) !== norm(snap.templateSuffix)) return true;
  if (input.seo) {
    if (norm(input.seo.title) !== norm(snap.seo?.title)) return true;
    if (norm(input.seo.description) !== norm(snap.seo?.description)) return true;
  }
  // an image is re-sent on every sync; compare by file name, the CDN url's
  // query string changes
  if (input.image && !sameImageFile(input.image.src, snap.image?.src)) return true;
  if (metafieldsDiffer(input.metafields, snap.metafields)) return true;
  if (input.sortOrder !== undefined && "sortOrder" in snap && norm(input.sortOrder) !== norm(snap.sortOrder)) return true;
  if (newRuleSet && ruleText(newRuleSet, metaobjectIds) !== ruleText(snap.ruleSet)) return true;
  if (newRuleSet && newStatusConditions && "statusConditions" in snap && statusText(newStatusConditions) !== statusText(snap.statusConditions)) {
    return true;
  }
  return false;
}

export function pageSnapshot(tp, writtenMetafields) {
  return {
    title: tp.title,
    handle: tp.handle,
    body: tp.body,
    isPublished: !!tp.isPublished,
    templateSuffix: tp.templateSuffix || null,
    metafields: metafieldBefore(writtenMetafields, (tp.metafields?.edges || []).map((e) => e.node)),
  };
}

export function pageWouldChange(snap, input) {
  for (const f of ["title", "handle", "body"]) {
    if (input[f] !== undefined && norm(input[f]) !== norm(snap[f])) return true;
  }
  if (input.isPublished !== undefined && !!input.isPublished !== snap.isPublished) return true;
  if (norm(input.templateSuffix) !== norm(snap.templateSuffix)) return true;
  return metafieldsDiffer(input.metafields, snap.metafields);
}

// Metafields to put back: values that existed are set again, keys the sync
// added are removed.
export function metafieldRestore(ownerId, before = []) {
  const set = [];
  const remove = [];
  for (const m of before) {
    if (m.absent) remove.push({ ownerId, namespace: m.namespace, key: m.key });
    else set.push({ ownerId, namespace: m.namespace, key: m.key, type: m.type, value: m.value });
  }
  return { set, remove };
}

// → inputs for productUpdate, productVariantsBulkUpdate and the metafields
export function productRestoreInputs(gid, snap, currentVariantIds = null) {
  const product = {
    id: gid,
    title: snap.title,
    handle: snap.handle,
    descriptionHtml: snap.descriptionHtml,
    vendor: snap.vendor,
    productType: snap.productType,
    tags: snap.tags,
    status: snap.status,
    templateSuffix: snap.templateSuffix,
    seo: { title: snap.seo?.title || "", description: snap.seo?.description || "" },
  };
  // Older snapshots don't have these; only put back what was kept. A product
  // that had no category (a newer snapshot records that as null) gets the one
  // the sync set cleared: category is a nullable ID, and an explicit null
  // unsets it (backup.server.js retries without it if Shopify refuses).
  if (snap.category) product.category = snap.category;
  else if ("category" in snap && snap.category === null) product.category = null;
  if (typeof snap.requiresSellingPlan === "boolean") product.requiresSellingPlan = snap.requiresSellingPlan;
  const alive = currentVariantIds ? new Set(currentVariantIds) : null;
  const kept = snap.variants.filter((v) => !alive || alive.has(v.id));
  const variants = kept.map((v) => {
    const out = {
      id: v.id,
      price: v.price,
      compareAtPrice: v.compareAtPrice ?? null,
      barcodes: v.barcode ? [{ value: v.barcode }] : [],
      inventoryItem: { sku: v.sku || null },
    };
    if (v.weight?.value != null) {
      out.inventoryItem.measurement = { weight: { value: v.weight.value, unit: v.weight.unit } };
    }
    if (v.taxable != null) out.taxable = v.taxable;
    if (v.inventoryPolicy != null) out.inventoryPolicy = v.inventoryPolicy;
    if (v.tracked != null) out.inventoryItem.tracked = v.tracked;
    if (v.requiresShipping != null) out.inventoryItem.requiresShipping = v.requiresShipping;
    if (v.countryCodeOfOrigin != null) out.inventoryItem.countryCodeOfOrigin = v.countryCodeOfOrigin;
    if (v.harmonizedSystemCode != null) out.inventoryItem.harmonizedSystemCode = v.harmonizedSystemCode;
    if (v.cost != null) out.inventoryItem.cost = v.cost;
    return out;
  });
  const metafields = metafieldRestore(gid, snap.metafields);
  for (const v of kept) {
    const vm = metafieldRestore(v.id, v.metafields || []);
    metafields.set.push(...vm.set);
    metafields.remove.push(...vm.remove);
  }
  return { product, variants, metafields };
}

export function collectionRestoreInput(gid, snap) {
  const collection = {
    id: gid,
    title: snap.title,
    handle: snap.handle,
    descriptionHtml: snap.descriptionHtml,
    templateSuffix: snap.templateSuffix,
    seo: { title: snap.seo?.title || "", description: snap.seo?.description || "" },
  };
  if (snap.image?.src) collection.image = { src: snap.image.src, altText: snap.image.altText || "" };
  // Every collection has a sort order, so a missing one only means an older
  // snapshot that didn't keep it: nothing to put back.
  if (snap.sortOrder) collection.sortOrder = snap.sortOrder;
  // A collection that had no image: the 2026-10 API has no documented way to
  // remove one (CollectionUpdateInput.image only sets), so an image the sync
  // added stays; backup.server.js logs a note when the collection has one now.
  const hadNoImage = "image" in snap && !snap.image?.src;
  return { collection, metafields: metafieldRestore(gid, snap.metafields), hadNoImage };
}

export function pageRestoreInput(gid, snap) {
  return {
    id: gid,
    page: {
      title: snap.title,
      handle: snap.handle,
      body: snap.body,
      isPublished: snap.isPublished,
      templateSuffix: snap.templateSuffix,
    },
    metafields: metafieldRestore(gid, snap.metafields),
  };
}

// A run that touched one item twice keeps two backups of it, and only the
// OLDEST is how the item looked before the run (the newer one was taken after
// the run's own first write). Restore that one per item; the newer ones are
// marked done without being written back. Rows must be oldest first.
export function oldestBackupPerItem(rows) {
  const restore = [];
  const superseded = [];
  const seen = new Set();
  for (const r of rows) {
    const k = `${r.kind}|${r.gid}`;
    if (seen.has(k)) superseded.push(r);
    else {
      seen.add(k);
      restore.push(r);
    }
  }
  return { restore, superseded };
}

// ── Blog posts, menus, policies, redirects, store metafields ─────────────────
// Same idea as products/collections/pages: what a sync overwrites on an item
// already here, kept so the run can be put back.

export function articleSnapshot(ta, writtenMetafields) {
  return {
    title: ta.title,
    handle: ta.handle,
    body: ta.body,
    summary: ta.summary ?? null,
    tags: ta.tags || [],
    isPublished: !!ta.isPublished,
    templateSuffix: ta.templateSuffix || null,
    author: ta.author?.name || null,
    metafields: metafieldBefore(writtenMetafields, (ta.metafields?.edges || []).map((e) => e.node)),
  };
}

export function articleWouldChange(snap, input) {
  for (const f of ["title", "handle", "body", "summary"]) {
    if (input[f] !== undefined && norm(input[f]) !== norm(snap[f])) return true;
  }
  if (input.tags !== undefined && sortedTags(input.tags) !== sortedTags(snap.tags)) return true;
  if (input.isPublished !== undefined && !!input.isPublished !== snap.isPublished) return true;
  if (input.templateSuffix !== undefined && norm(input.templateSuffix) !== norm(snap.templateSuffix)) return true;
  if (input.author?.name !== undefined && norm(input.author.name) !== norm(snap.author)) return true;
  // the featured image is re-sent on every sync and isn't kept; a sync that
  // changes nothing else is not backed up for it
  return metafieldsDiffer(input.metafields, snap.metafields);
}

export function articleRestoreInput(gid, snap) {
  const article = {
    title: snap.title,
    handle: snap.handle,
    body: snap.body,
    summary: snap.summary ?? "",
    tags: snap.tags,
    isPublished: snap.isPublished,
    templateSuffix: snap.templateSuffix,
  };
  if (snap.author) article.author = { name: snap.author };
  return { id: gid, article, metafields: metafieldRestore(gid, snap.metafields) };
}

// A menu item as read (title type url resourceId tags items) → the same item
// for menuUpdate. Items are sent without ids, which replaces the menu's
// current items with these.
function menuItemInput(i) {
  const out = { title: i.title, type: i.type, tags: i.tags || [] };
  if (i.resourceId) out.resourceId = i.resourceId;
  else if (i.type !== "FRONTPAGE" && i.type !== "SEARCH" && i.url) out.url = i.url;
  if (i.items?.length) out.items = i.items.map(menuItemInput);
  return out;
}

export function menuSnapshot(tm) {
  return { title: tm.title, handle: tm.handle, items: (tm.items || []).map(menuItemInput) };
}

export function menuRestoreInput(gid, snap) {
  return { id: gid, title: snap.title, handle: snap.handle, items: snap.items || [] };
}
