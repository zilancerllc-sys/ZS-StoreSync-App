// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — Store Backup & Restore: the pure parts
//
//  The store's OWN products are read on a schedule (Shopify bulk operations),
//  normalised into a snapshot, and a new version is kept only when the
//  snapshot's hash changes. Snapshot bodies and image copies go to R2
//  (lib/backup-store.server.js); Postgres keeps only a small index
//  (store-backup.server.js). Nothing here touches the network or the database.
// ═════════════════════════════════════════════════════════════════════════════
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";

// ── Plans (decided by Masud, 21 Dec 2026 — don't change without asking) ─────
// Free: no backups, deletion alerts only. Backups never use sync credits.
export const BACKUP_PLANS = {
  starter: { frequency: "daily", maxProducts: 500 },
  growth: { frequency: "daily", maxProducts: 5000 },
  pro: { frequency: "every6h", maxProducts: 100000 },
};
export function backupPlan(plan) {
  return BACKUP_PLANS[plan] || null;
}

// Backups are kept for as long as the store is on a paid plan; after it drops
// to Free they are deleted this many days later (a re-subscribe keeps them).
export const PURGE_GRACE_DAYS = 7;
// More than this many products deleted within the window → email right away.
export const DELETE_ALERT = { count: 20, windowMinutes: 10, cooldownHours: 6 };
// A "Back up now" press is allowed this often.
export const MANUAL_BACKUP_COOLDOWN_MS = 30 * 60 * 1000;
// Stock levels are a per-run sheet, not a version; old sheets go after this.
export const STOCK_SHEET_DAYS = 14;

// Daily backups start at an hour derived from the shop, so stores don't all
// run at once. Every-6-hours runs at 00/06/12/18 UTC plus the same offset.
export function shopHourOffset(shop) {
  const h = createHash("sha1").update(String(shop)).digest();
  return { hour: h[0] % 24, minute: h[1] % 60 };
}

export function nextBackupAt(plan, shop, from = new Date()) {
  const p = backupPlan(plan);
  if (!p) return null;
  const { hour, minute } = shopHourOffset(shop);
  const base = from.getTime();
  const step = p.frequency === "every6h" ? 6 : 24;
  const firstHour = p.frequency === "every6h" ? hour % 6 : hour;
  const d = new Date(from);
  d.setUTCHours(firstHour, minute, 0, 0);
  while (d.getTime() <= base) d.setUTCHours(d.getUTCHours() + step);
  return d;
}

// ── Keys in the bucket ──────────────────────────────────────────────────────
const shopDir = (shop) => `shops/${String(shop).toLowerCase()}`;
export const shopPrefix = (shop) => `${shopDir(shop)}/`;
const numericId = (gid) => String(gid).split("/").pop();
export const versionKey = (shop, productGid, hash) =>
  `${shopDir(shop)}/v/${numericId(productGid)}/${hash.slice(0, 24)}.json.gz`;
export const stockKey = (shop, runId) => `${shopDir(shop)}/stock/${runId}.json.gz`;
export function imageKey(shop, sha256, fileName) {
  const safe = String(fileName || "image").replace(/[^A-Za-z0-9._-]+/g, "-").slice(-120) || "image";
  return `${shopDir(shop)}/img/${sha256.slice(0, 32)}/${safe}`;
}

export const packJson = (obj) => gzipSync(Buffer.from(JSON.stringify(obj), "utf8"));
export const unpackJson = (buf) => JSON.parse(gunzipSync(Buffer.from(buf)).toString("utf8"));

// A CDN url without its query string (which changes between reads), and the
// file name at the end of it.
export const urlPath = (u) => String(u || "").split("?")[0];
export const fileNameOf = (u) => decodeURIComponent(urlPath(u).split("/").pop() || "");
// Shopify adds "_<uuid>" to a re-uploaded file's name; the original name
// without it is what a restore uploads under.
export function cleanFileName(name) {
  return String(name || "").replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.[A-Za-z0-9]+$)/i, "");
}
export const srcKeyOf = (u) => createHash("sha1").update(urlPath(u)).digest("hex");

// ── Bulk queries ────────────────────────────────────────────────────────────
// At most five connections and two levels each (Shopify's limit), so the
// product read, the manual-collection membership and stock are three reads.
// Sales channels are read as one boolean per publication instead of a
// connection: `pubIds` are the store's publications at backup time.
export function productsBulkQuery(pubIds = []) {
  const pubs = pubIds.map((id, i) => `pub${i}: publishedOnPublication(publicationId: ${JSON.stringify(id)})`).join("\n          ");
  return `{
  products {
    edges {
      node {
        id handle title descriptionHtml vendor productType tags status templateSuffix
        isGiftCard giftCardTemplateSuffix requiresSellingPlan
        seo { title description }
        category { id }
        options { name position values }
        ${pubs}
        variants {
          edges {
            node {
              id title position sku barcode price compareAtPrice taxable inventoryPolicy
              selectedOptions { name value }
              image { url }
              inventoryItem {
                tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode
                unitCost { amount }
                measurement { weight { value unit } }
              }
              metafields { edges { node { id namespace key type value } } }
            }
          }
        }
        media {
          edges {
            node {
              id mediaContentType alt
              ... on MediaImage { image { url } }
              ... on ExternalVideo { originUrl }
            }
          }
        }
        metafields { edges { node { id namespace key type value } } }
      }
    }
  }
}`;
}

export const COLLECTIONS_BULK_QUERY = `{
  collections(query: "collection_type:custom") {
    edges { node { id handle title productsCount { count } products { edges { node { id } } } } }
  }
}`;

// ProductVariant.barcode is deprecated in 2026-10: a variant can carry up to
// 20 barcodes (each with an optional type). `barcodes` is a connection, and the
// product read already uses all five connections a bulk query may have, so the
// full lists come from this separate read (joined by variant id).
export const BARCODES_BULK_QUERY = `{
  productVariants {
    edges { node { id barcodes { edges { node { value type } } } } }
  }
}`;

export const STOCK_BULK_QUERY = `{
  inventoryItems {
    edges {
      node {
        id tracked
        variant { id product { id } }
        inventoryLevels { edges { node { location { id } quantities(names: ["available"]) { name quantity } } } }
      }
    }
  }
}`;

const gidType = (id) => String(id || "").split("/")[3] || "";

// Bulk output is one object per line, children with __parentId. Shopify does
// not keep them next to their parent; runBulk (lib/bulk-jsonl-join.js) hands
// the lines on grouped: each parent, then its children. Products are emitted one at a time so a big store never sits in
// memory whole. A child whose parent isn't the product being built is counted
// as an orphan (the run is then not trusted for deletion checks).
export function createProductAssembler(onProduct) {
  let cur = null;
  let variants = null;
  let orphans = 0;
  let count = 0;
  const flush = async (last = false) => {
    if (!cur) return;
    const p = cur;
    cur = null;
    count++;
    await onProduct(p, last);
  };
  return {
    async push(o) {
      if (!o.__parentId) {
        if (gidType(o.id) !== "Product") return;
        await flush();
        cur = { ...o, variants: [], media: [], metafields: [] };
        variants = new Map();
        return;
      }
      if (cur && o.__parentId === cur.id) {
        const t = gidType(o.id);
        if (t === "ProductVariant") {
          const v = { ...o, metafields: [] };
          delete v.__parentId;
          cur.variants.push(v);
          variants.set(v.id, v);
        } else if (t === "Metafield") {
          cur.metafields.push(o);
        } else {
          cur.media.push(o);
        }
        return;
      }
      if (cur && variants.has(o.__parentId)) {
        variants.get(o.__parentId).metafields.push(o);
        return;
      }
      orphans++;
    },
    async end() {
      await flush(true); // the only one a list that ends too soon can have cut
      return { count, orphans };
    },
  };
}

// collections bulk lines → Map(productGid → [{ id, handle, title }])
export function createCollectionIndex() {
  const byProduct = new Map();
  const cols = new Map();
  const sizes = new Map(); // id → { has: products read, says: what Shopify counts }
  return {
    push(o) {
      if (!o.__parentId) {
        if (gidType(o.id) === "Collection") {
          if (cols.has(o.id)) return;
          cols.set(o.id, { id: o.id, handle: o.handle, title: o.title });
          sizes.set(o.id, { has: new Set(), says: o.productsCount?.count ?? 0 });
        }
        return;
      }
      const c = cols.get(o.__parentId);
      if (!c || sizes.get(c.id).has.has(o.id)) return;
      sizes.get(c.id).has.add(o.id);
      if (!byProduct.has(o.id)) byProduct.set(o.id, []);
      byProduct.get(o.id).push(c);
    },
    // collections with fewer products than Shopify counts in them
    short: () => [...sizes].filter(([, s]) => s.has.size < s.says).map(([id]) => id),
    byProduct,
    collections: cols,
  };
}

// stock bulk lines → { productGid: { variantGid: { locationGid: available } } }
export function createStockIndex() {
  const items = new Map();
  const sheet = {};
  return {
    push(o) {
      if (!o.__parentId) {
        if (gidType(o.id) === "InventoryItem" && o.variant?.id && o.tracked) {
          items.set(o.id, { v: o.variant.id, p: o.variant.product?.id });
        }
        return;
      }
      const it = items.get(o.__parentId);
      if (!it || !it.p || !o.location?.id) return;
      const q = (o.quantities || []).find((x) => x.name === "available");
      if (!q) return;
      ((sheet[it.p] ||= {})[it.v] ||= {})[o.location.id] = q.quantity;
    },
    sheet,
  };
}

// barcodes bulk lines → Map(variantGid → [{ value, type }]).
// Only lists the single (deprecated) `barcode` field can't express are kept:
// more than one barcode, or a typed one. That keeps memory small on big stores
// (most variants have one plain barcode) and keeps the snapshot hash of every
// ordinary product unchanged, so this doesn't write a new version for each.
// Children follow their variant (like the product read); a barcode line whose
// variant isn't the current one is counted as an orphan.
export function createBarcodeIndex() {
  const byVariant = new Map();
  let curId = null;
  let cur = [];
  let orphans = 0;
  const flush = () => {
    if (curId && richBarcodes(cur)) byVariant.set(curId, cur);
    curId = null;
    cur = [];
  };
  return {
    push(o) {
      if (!o.__parentId) {
        if (gidType(o.id) !== "ProductVariant") return;
        flush();
        curId = o.id;
        return;
      }
      if (o.__parentId !== curId) {
        orphans++;
        return;
      }
      if (o.value != null && o.value !== "") cur.push({ value: String(o.value), type: o.type || null });
    },
    end() {
      flush();
      return { orphans };
    },
    byVariant,
  };
}
const richBarcodes = (list) => list.length > 1 || list.some((b) => b.type);

// A variant's barcodes as [{ value, type }], from a snapshot (old ones only
// have `barcode`) or from a live read (`barcodes` is a list or a connection).
export function barcodesOf(v) {
  const raw = Array.isArray(v?.barcodes) ? v.barcodes : v?.barcodes?.nodes || v?.barcodes?.edges?.map((e) => e.node) || null;
  const list = (raw || []).filter((b) => b && b.value != null && b.value !== "").map((b) => ({ value: String(b.value), type: b.type || null }));
  if (list.length) return list;
  return v?.barcode ? [{ value: String(v.barcode), type: null }] : [];
}

// ── Snapshot ────────────────────────────────────────────────────────────────
const s = (v) => (v == null ? null : String(v));
const mf = (m) => ({ namespace: m.namespace, key: m.key, type: m.type, value: m.value });
const byMfKey = (a, b) => `${a.namespace}.${a.key}`.localeCompare(`${b.namespace}.${b.key}`);

// raw: one assembled product. collections: [{id,handle,title}] it is in
// (manual only). pubIds: the publication ids the query asked about.
export function normalizeProduct(raw, { collections = [], pubIds = [] } = {}) {
  const publications = pubIds.filter((_, i) => raw[`pub${i}`] === true).sort();
  return {
    v: 1,
    id: raw.id,
    handle: raw.handle,
    title: raw.title,
    descriptionHtml: raw.descriptionHtml || "",
    vendor: raw.vendor || "",
    productType: raw.productType || "",
    tags: [...(raw.tags || [])].map(String).sort(),
    status: raw.status,
    templateSuffix: raw.templateSuffix || null,
    giftCard: !!raw.isGiftCard,
    giftCardTemplateSuffix: raw.giftCardTemplateSuffix || null,
    requiresSellingPlan: !!raw.requiresSellingPlan,
    seo: { title: raw.seo?.title || null, description: raw.seo?.description || null },
    category: raw.category?.id || null,
    options: (raw.options || []).map((o) => ({ name: o.name, position: o.position, values: [...(o.values || [])] })),
    variants: [...(raw.variants || [])]
      .sort((a, b) => (a.position || 0) - (b.position || 0))
      .map((v) => {
        const bcs = barcodesOf(v);
        return {
          id: v.id,
          title: v.title,
          position: v.position,
          sku: v.sku || "",
          barcode: v.barcode || bcs[0]?.value || "",
          // only when `barcode` alone would lose something (see createBarcodeIndex)
          ...(richBarcodes(bcs) ? { barcodes: bcs } : {}),
          price: s(v.price),
          compareAtPrice: s(v.compareAtPrice),
          taxable: v.taxable ?? null,
          inventoryPolicy: v.inventoryPolicy || null,
          selectedOptions: (v.selectedOptions || []).map((o) => ({ name: o.name, value: o.value })),
          image: v.image?.url ? urlPath(v.image.url) : null,
          inventoryItem: {
            tracked: v.inventoryItem?.tracked ?? null,
            requiresShipping: v.inventoryItem?.requiresShipping ?? null,
            countryCodeOfOrigin: v.inventoryItem?.countryCodeOfOrigin || null,
            harmonizedSystemCode: v.inventoryItem?.harmonizedSystemCode || null,
            cost: s(v.inventoryItem?.unitCost?.amount),
            weight: v.inventoryItem?.measurement?.weight
              ? { value: v.inventoryItem.measurement.weight.value, unit: v.inventoryItem.measurement.weight.unit }
              : null,
          },
          metafields: (v.metafields || []).map(mf).sort(byMfKey),
        };
      }),
    media: (raw.media || []).map((m) => {
      if (m.mediaContentType === "IMAGE") return { id: m.id, type: "IMAGE", alt: m.alt || "", src: urlPath(m.image?.url) };
      if (m.mediaContentType === "EXTERNAL_VIDEO") return { id: m.id, type: "EXTERNAL_VIDEO", alt: m.alt || "", src: m.originUrl || "" };
      return { id: m.id, type: m.mediaContentType || "OTHER", alt: m.alt || "", src: null };
    }),
    metafields: (raw.metafields || []).map(mf).sort(byMfKey),
    collections: [...collections].map((c) => ({ id: c.id, handle: c.handle, title: c.title })).sort((a, b) => a.id.localeCompare(b.id)),
    publications,
  };
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

// The R2 key of a stored image copy (media[].key) is not part of the hash:
// it is derived from the image, so the same product hashes the same whether
// or not its images were copied yet.
export function snapshotHash(snap) {
  const bare = { ...snap, media: (snap.media || []).map(({ key, ...m }) => m) };
  return createHash("sha256").update(canonical(bare)).digest("hex");
}

export const skusOf = (snap) =>
  [...new Set((snap.variants || []).map((v) => v.sku).filter(Boolean))].join(" ").slice(0, 300);

// ── What changed between two snapshots ──────────────────────────────────────
const short = (v, n = 160) => {
  const t = v == null ? "" : String(v);
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const plain = (html) => String(html || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const variantKey = (v) => (v.selectedOptions || []).map((o) => `${o.name}=${o.value}`).join("|") || v.title;

// → [{ field, before, after }] reading "before" as `from`, "after" as `to`.
// Used for "what a restore will change" (from = live product, to = version)
// and for "what changed in this version" (from = older, to = newer).
export function diffSnapshots(from, to) {
  const rows = [];
  if (!from || !to) return rows;
  const add = (field, a, b) => {
    if (canonical(a ?? null) !== canonical(b ?? null)) rows.push({ field, before: short(a), after: short(b) });
  };
  add("Title", from.title, to.title);
  add("Handle", from.handle, to.handle);
  add("Status", from.status, to.status);
  add("Vendor", from.vendor, to.vendor);
  add("Product type", from.productType, to.productType);
  add("Tags", (from.tags || []).join(", "), (to.tags || []).join(", "));
  if (from.descriptionHtml !== to.descriptionHtml) add("Description", plain(from.descriptionHtml), plain(to.descriptionHtml) || "—");
  add("SEO title", from.seo?.title, to.seo?.title);
  add("SEO description", from.seo?.description, to.seo?.description);
  add("Theme template", from.templateSuffix, to.templateSuffix);
  add("Category", from.category, to.category);
  add(
    "Options",
    (from.options || []).map((o) => `${o.name}: ${o.values.join("/")}`).join("; "),
    (to.options || []).map((o) => `${o.name}: ${o.values.join("/")}`).join("; "),
  );
  add(
    "Collections",
    (from.collections || []).map((c) => c.title).join(", "),
    (to.collections || []).map((c) => c.title).join(", "),
  );
  add("Sales channels", (from.publications || []).length, (to.publications || []).length);
  const imgs = (snap) => (snap.media || []).filter((m) => m.src).map((m) => cleanFileName(fileNameOf(m.src)));
  add("Images", imgs(from).join(", "), imgs(to).join(", "));
  const mfText = (list) => (list || []).map((m) => `${m.namespace}.${m.key}=${m.value}`);
  const fm = new Set(mfText(from.metafields));
  const tm = new Set(mfText(to.metafields));
  const mfChanged = [...new Set([...fm, ...tm].filter((x) => !(fm.has(x) && tm.has(x))).map((x) => x.split("=")[0]))];
  if (mfChanged.length) rows.push({ field: "Metafields", before: "", after: short(mfChanged.join(", ")) });

  const fv = new Map((from.variants || []).map((v) => [variantKey(v), v]));
  const tv = new Map((to.variants || []).map((v) => [variantKey(v), v]));
  for (const [k, v] of tv) {
    const o = fv.get(k);
    const label = v.title && v.title !== "Default Title" ? `${v.title}: ` : "";
    if (!o) {
      rows.push({ field: "Variant", before: "", after: `${v.title} (${v.sku || "no SKU"}, ${v.price})` });
      continue;
    }
    add(`${label}Price`, o.price, v.price);
    add(`${label}Compare-at price`, o.compareAtPrice, v.compareAtPrice);
    add(`${label}SKU`, o.sku, v.sku);
    const bcText = (x) => barcodesOf(x).map((b) => b.value).join(", ");
    add(`${label}Barcode`, bcText(o), bcText(v));
    add(`${label}Cost`, o.inventoryItem?.cost, v.inventoryItem?.cost);
    add(`${label}Weight`, o.inventoryItem?.weight ? `${o.inventoryItem.weight.value} ${o.inventoryItem.weight.unit}` : "", v.inventoryItem?.weight ? `${v.inventoryItem.weight.value} ${v.inventoryItem.weight.unit}` : "");
    add(`${label}Country of origin`, o.inventoryItem?.countryCodeOfOrigin, v.inventoryItem?.countryCodeOfOrigin);
    add(`${label}HS code`, o.inventoryItem?.harmonizedSystemCode, v.inventoryItem?.harmonizedSystemCode);
    const vfm = new Set(mfText(o.metafields));
    const vtm = new Set(mfText(v.metafields));
    const vChanged = [...new Set([...vfm, ...vtm].filter((x) => !(vfm.has(x) && vtm.has(x))).map((x) => x.split("=")[0]))];
    if (vChanged.length) rows.push({ field: `${label}Metafields`, before: "", after: short(vChanged.join(", ")) });
  }
  for (const [k, o] of fv) {
    if (!tv.has(k)) rows.push({ field: "Variant", before: `${o.title} (${o.sku || "no SKU"}, ${o.price})`, after: "" });
  }
  return rows;
}

// Is `made` what a restore of `snap` makes, finished or not? Its images,
// collections and sales channels are added one after the other, so some may be
// missing; anything more or different was put there by someone else.
export function isPartOf(made, snap) {
  const within = (a, b) => {
    const of = new Set(b);
    return a.every((x) => of.has(x));
  };
  const images = (s) => (s.media || []).filter((m) => m.src).map((m) => `${cleanFileName(fileNameOf(m.src))}|${m.alt}`);
  return (
    !diffSnapshots(made, snap).some((r) => !/^(Images|Collections|Sales channels)$/.test(r.field)) &&
    within(images(made), images(snap)) &&
    within((made.collections || []).map((c) => c.id), (snap.collections || []).map((c) => c.id)) &&
    within((made.publications || []).map(canonical), (snap.publications || []).map(canonical))
  );
}

// Short labels of what changed, for the version list.
export function changedFields(from, to) {
  if (!from) return ["First backup"];
  const fields = diffSnapshots(from, to).map((r) => (r.field.includes(": ") ? r.field.split(": ").pop() : r.field));
  return [...new Set(fields)];
}

// ── Restore ─────────────────────────────────────────────────────────────────
// Metafields in another app's namespace can't be written by this app.
export const unwritableNamespace = (ns) => ns === "app" || String(ns).startsWith("app--");

// Which live variant each saved variant updates on an in-place restore:
// Map savedVariantId → liveVariantId. The same id first; a version captured
// before the product (or a variant) was re-created has other ids, so it is
// matched by its selected option values, then by SKU. A saved variant with no
// match is created new. existing.variants: [{ id, selectedOptions, sku }].
export function matchLiveVariants(variants, existing) {
  const map = new Map();
  if (!existing?.variantIds) return map;
  const taken = new Set();
  for (const v of variants || []) {
    if (v.id && existing.variantIds.has(v.id)) {
      map.set(v.id, v.id);
      taken.add(v.id);
    }
  }
  const live = existing.variants || [];
  const optKey = (v) => JSON.stringify((v.selectedOptions || []).map((o) => [o.name, o.value]));
  const pass = (keyOf) => {
    for (const v of variants || []) {
      if (!v.id || map.has(v.id)) continue;
      const k = keyOf(v);
      if (!k) continue;
      const hit = live.find((l) => !taken.has(l.id) && keyOf(l) === k);
      if (hit) {
        map.set(v.id, hit.id);
        taken.add(hit.id);
      }
    }
  };
  pass(optKey);
  pass((v) => v.sku || "");
  return map;
}

// snap → productSet input.
// opts.imageUrl(media) → a URL Shopify can fetch the image from (R2 signed)
// opts.existing        → { variantIds:Set, mediaIds:Set, variants?, snap? } when
//                        (snap: what it has now; a value it has and the version
//                        hasn't is cleared)
//                        updating the product in place; null when creating it
//                        again (variants: see matchLiveVariants)
// opts.collections     → Set of collection ids still on the store
// opts.locations       → Set of location ids still active
// opts.stock           → { variantGid: { locationGid: qty } } (new variants only)
// → { input, notes, stock: { wanted, found } }: tracked variants created new,
//   and how many of them had saved stock
// opts.skip            → { metafields, collections, files } for retries
export function productSetInput(snap, opts = {}) {
  const { imageUrl = () => null, existing = null, collections = null, locations = null, stock = null, skip = {} } = opts;
  const notes = [];
  const input = {
    title: snap.title,
    handle: snap.handle,
    descriptionHtml: snap.descriptionHtml || "",
    vendor: snap.vendor || "",
    productType: snap.productType || "",
    tags: snap.tags || [],
    status: snap.status,
    seo: { title: snap.seo?.title || "", description: snap.seo?.description || "" },
    requiresSellingPlan: !!snap.requiresSellingPlan,
  };
  if (snap.templateSuffix || existing) input.templateSuffix = snap.templateSuffix || null;
  const clear = !skip.cleared;
  if (snap.category) input.category = snap.category;
  else if (clear && existing?.snap?.category) input.category = null;
  if (!existing && snap.giftCard) {
    input.giftCard = true;
    if (snap.giftCardTemplateSuffix) input.giftCardTemplateSuffix = snap.giftCardTemplateSuffix;
  }
  input.productOptions = (snap.options || []).map((o) => ({
    name: o.name,
    position: o.position,
    values: (o.values || []).map((v) => ({ name: v })),
  }));

  // media → files, keyed by path so a variant image can point at the same one
  const fileFor = new Map();
  const files = [];
  if (!skip.files) {
    let skippedMedia = 0;
    for (const m of snap.media || []) {
      let f = null;
      if (existing?.mediaIds?.has(m.id)) f = { id: m.id, alt: m.alt || "" };
      else if (m.type === "IMAGE" && m.src) {
        const url = imageUrl(m) || m.src;
        f = { originalSource: url, alt: m.alt || "", contentType: "IMAGE" };
        const name = cleanFileName(fileNameOf(m.src));
        if (name) f.filename = name;
      } else if (m.type === "EXTERNAL_VIDEO" && m.src) {
        f = { originalSource: m.src, alt: m.alt || "", contentType: "EXTERNAL_VIDEO" };
      }
      if (!f) {
        skippedMedia++;
        continue;
      }
      files.push(f);
      if (m.src) fileFor.set(urlPath(m.src), f);
    }
    if (skippedMedia) notes.push(`${skippedMedia} video/3D media not restored (only images and external videos are kept)`);
    input.files = files;
  }

  const metafieldsOf = (list) =>
    (list || []).filter((m) => !unwritableNamespace(m.namespace)).map((m) => ({ namespace: m.namespace, key: m.key, type: m.type, value: m.value }));
  if (!skip.metafields) input.metafields = metafieldsOf(snap.metafields);

  let lostStock = 0;
  const stockCount = { wanted: 0, found: 0 };
  const idMap = matchLiveVariants(snap.variants, existing);
  const nowById = new Map((existing?.snap?.variants || []).map((v) => [v.id, v]));
  input.variants = (snap.variants || []).map((v) => {
    const out = {
      optionValues: (v.selectedOptions || []).map((o) => ({ optionName: o.name, name: o.value })),
      price: v.price,
      compareAtPrice: v.compareAtPrice ?? null,
      sku: v.sku || "",
      position: v.position,
    };
    if (idMap.has(v.id)) out.id = idMap.get(v.id);
    // all of the version's barcodes; a variant that exists gets the list even
    // when empty, so barcodes added since that version are taken off again
    const bcs = barcodesOf(v);
    if (bcs.length || out.id) out.barcodes = bcs.map((b) => (b.type ? { value: b.value, type: b.type } : { value: b.value }));
    if (v.taxable != null) out.taxable = v.taxable;
    if (v.inventoryPolicy) out.inventoryPolicy = v.inventoryPolicy;
    const ii = v.inventoryItem || {};
    const item = {};
    if (ii.tracked != null) item.tracked = ii.tracked;
    if (ii.requiresShipping != null) item.requiresShipping = ii.requiresShipping;
    if (ii.countryCodeOfOrigin) item.countryCodeOfOrigin = ii.countryCodeOfOrigin;
    if (ii.harmonizedSystemCode) item.harmonizedSystemCode = ii.harmonizedSystemCode;
    if (ii.cost != null) item.cost = ii.cost;
    if (ii.weight?.value != null) item.measurement = { weight: { value: Number(ii.weight.value), unit: ii.weight.unit } };
    const now = clear && out.id ? nowById.get(out.id) : null;
    const has = now?.inventoryItem || {};
    if (has.countryCodeOfOrigin && !ii.countryCodeOfOrigin) item.countryCodeOfOrigin = null;
    if (has.harmonizedSystemCode && !ii.harmonizedSystemCode) item.harmonizedSystemCode = null;
    if (has.cost != null && ii.cost == null) item.cost = null;
    if (Number(has.weight?.value) && ii.weight?.value == null) item.measurement = { weight: { value: 0, unit: has.weight.unit } };
    if (Object.keys(item).length) out.inventoryItem = item;
    if (!skip.metafields && (v.metafields?.length || now?.metafields?.length)) out.metafields = metafieldsOf(v.metafields);
    if (!skip.files && v.image && fileFor.has(v.image)) out.file = fileFor.get(v.image);
    if (!out.id && ii.tracked) stockCount.wanted++;
    if (!out.id && ii.tracked && stock?.[v.id]) {
      stockCount.found++;
      const q = Object.entries(stock[v.id])
        .filter(([loc]) => !locations || locations.has(loc))
        .map(([loc, qty]) => ({ locationId: loc, name: "available", quantity: Number(qty) || 0 }));
      lostStock += Object.keys(stock[v.id]).length - q.length;
      if (q.length) out.inventoryQuantities = q;
    }
    return out;
  });
  if (lostStock) notes.push(`stock at ${lostStock} location(s) that no longer exist was not set`);

  if (!skip.collections) {
    const all = (snap.collections || []).map((c) => c.id);
    const alive = collections ? all.filter((id) => collections.has(id)) : all;
    if (alive.length < all.length) notes.push(`${all.length - alive.length} collection(s) no longer exist`);
    input.collections = alive;
  }
  return { input, notes, stock: stockCount };
}

// What to leave out of a productSet Shopify refused, so the rest is restored.
// input: what was sent; errors: its userErrors ({ field, message });
// left: what is left out already: { metafields, collections, files, cleared
// (values the version doesn't have stay as they are) } and
// fields, a Set of single metafields ("care" of variant 2 = "2:custom.care").
// → a larger `left`, or null when there is nothing more to leave out.
export function leaveOut(input, errors, left = {}) {
  const fields = new Set(left.fields || []);
  let found = 0;
  for (const e of errors || []) {
    const path = [].concat(e?.field || []).map(String);
    const i = path.lastIndexOf("metafields");
    if (i < 0 || !/^\d+$/.test(path[i + 1] || "")) continue;
    const v = path[i - 2] === "variants" ? Number(path[i - 1]) : null;
    const m = (v == null ? input.metafields : input.variants?.[v]?.metafields)?.[Number(path[i + 1])];
    if (!m) continue;
    fields.add(`${v ?? "product"}:${m.namespace}.${m.key}`);
    found++;
  }
  if (found) return { ...left, fields };
  const text = (errors || []).map((e) => `${[].concat(e?.field || []).join(".")} ${e?.message || ""}`).join(" ");
  const clears = input.category === null || (input.variants || []).some((v) => Object.values(v.inventoryItem || {}).includes(null));
  if (!left.cleared && clears && /category|country|harmonized|\bcost\b|weight|measurement/i.test(text)) return { ...left, cleared: true };
  const order = ["metafields", "collections", "files"];
  const named = order.filter((k) => !left[k] && { metafields: /metafield/i, collections: /collection/i, files: /\bfiles?\b|media|image|originalSource/i }[k].test(text));
  const next = named[0] || order.find((k) => !left[k]);
  return next ? { ...left, [next]: true } : null;
}
// input without the single metafields in left.fields
export function withoutFields(input, left = {}) {
  if (!left.fields?.size) return input;
  const keep = (who) => (m) => !left.fields.has(`${who}:${m.namespace}.${m.key}`);
  return {
    ...input,
    ...(input.metafields ? { metafields: input.metafields.filter(keep("product")) } : {}),
    variants: (input.variants || []).map((v, i) => (v.metafields ? { ...v, metafields: v.metafields.filter(keep(i)) } : v)),
  };
}
export function fallbackNote(skip) {
  const parts = [];
  if (skip.metafields) parts.push("metafields");
  if (skip.collections) parts.push("collections");
  if (skip.files) parts.push("images");
  if (!skip.metafields && skip.fields?.size) {
    const names = [...new Set([...skip.fields].map((f) => f.slice(f.indexOf(":") + 1)))];
    parts.push(`the metafield(s) ${names.slice(0, 5).join(", ")}${names.length > 5 ? "…" : ""}`);
  }
  const kept = skip.cleared ? "category, cost, country, HS code and weight that were added since then are still there (Shopify didn't let them be removed)" : "";
  return [parts.length ? `restored without ${parts.join(", ")} (Shopify refused them)` : "", kept].filter(Boolean).join("; ") || null;
}

// ── Stock sheets ────────────────────────────────────────────────────────────
// Which per-run stock sheets can hold a product's stock, newest first.
// sheets: [{ startedAt, ... }] newest first; bp: the BackupProduct row.
// A run reads stock AFTER its product read, so a product found deleted by run
// R (deletedAt = R.startedAt) or deleted by webhook during R is not in R's
// sheet: only sheets that started strictly before the deletion count. A product
// not (yet) known as deleted was in the sheet of the run that last saw it.
export function sheetsFor(sheets, bp) {
  const t = (d) => new Date(d).getTime();
  if (bp?.deletedAt) return sheets.filter((r) => t(r.startedAt) < t(bp.deletedAt));
  if (bp?.lastSeenAt) return sheets.filter((r) => t(r.startedAt) <= t(bp.lastSeenAt));
  return sheets;
}
// Sheets pruning keeps for a deleted product: the newest two before the
// deletion (a webhook deletion during a run leaves the product out of that
// run's sheet, so the one before it is what a restore finds).
export const SHEETS_KEPT_PER_DELETION = 2;

// ── Products replaced by a restore ──────────────────────────────────────────
// Restoring a deleted product onto the URL of another product (B) overwrites
// B. B's backup history moves to a key that is no product id, so it stays
// listed as deleted and restorable and never mixes with the restored product's.
export const tombstoneKey = (gid, at = Date.now()) => `replaced:${gid}:${at}`;
// A key that is a real Shopify product id (anything else is a moved history
// whose product is gone by definition).
export const isProductGid = (key) => String(key || "").startsWith("gid://shopify/Product/");

// ── Deletion alert ──────────────────────────────────────────────────────────
export function shouldAlert({ recentDeletes, lastAlertAt, now = new Date() }) {
  if (recentDeletes <= DELETE_ALERT.count) return false;
  if (lastAlertAt && now.getTime() - new Date(lastAlertAt).getTime() < DELETE_ALERT.cooldownHours * 3600 * 1000) {
    return false;
  }
  return true;
}

// ── After a plan change ─────────────────────────────────────────────────────
// → { purgeAfter } to write on the shop's backup row (undefined = no change)
export function purgeAfterFor(plan, current, now = new Date()) {
  if (backupPlan(plan)) return { purgeAfter: null };
  if (current) return { purgeAfter: undefined };
  return { purgeAfter: new Date(now.getTime() + PURGE_GRACE_DAYS * 24 * 3600 * 1000) };
}
