// app/lib/media-plan.js
// Pure planning for product media (migrator.server.js):
//  - which file to download for a Shopify-hosted video or 3D model, within
//    Shopify's upload limits (they must be uploaded again: Shopify refuses
//    another store's CDN URL for them);
//  - which source media a target product is missing (sync), compared by
//    file name;
//  - which variant gets which image on the target (variant images).

// Shopify's limits for uploaded product media / files.
export const MEDIA_LIMITS = {
  VIDEO: 1024 * 1024 * 1024, // 1 GB
  MODEL_3D: 500 * 1024 * 1024, // 500 MB
};

export function fileKeyFromUrl(url) {
  if (!url) return null;
  try {
    return new URL(url).pathname.split("/").pop() || null;
  } catch {
    return String(url).split("?")[0].split("/").pop() || null;
  }
}

// Shopify renames a re-uploaded file "name_<uuid>.ext" when the name is taken;
// compare without that suffix so a copy still matches its original.
export function mediaNameKey(name) {
  const base = String(name || "").toLowerCase();
  if (!base) return null;
  return base.replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.[a-z0-9]+$)/, "");
}

// The key a media node is matched by across stores.
export function mediaKey(m) {
  if (!m) return null;
  if (m.mediaContentType === "IMAGE" || m.image) return mediaNameKey(fileKeyFromUrl(m.image?.url));
  if (m.mediaContentType === "EXTERNAL_VIDEO" || m.originUrl) return m.originUrl ? `ext:${m.originUrl}` : null;
  if (m.filename) return mediaNameKey(m.filename);
  return null;
}

const sizeOf = (s) => Number(s?.fileSize ?? s?.filesize ?? 0) || 0;

// Video / Model3d node → { url, filename, mimeType, fileSize, resource } or
// { skip: reason }. The original upload is preferred, else the largest
// rendition (mp4 for video, glb for 3D) that fits under the limit.
export function pickUploadSource(m) {
  const resource = m?.mediaContentType === "MODEL_3D" ? "MODEL_3D" : "VIDEO";
  const limit = MEDIA_LIMITS[resource];
  const fits = (s) => s?.url && (sizeOf(s) === 0 || sizeOf(s) <= limit);
  const want = resource === "VIDEO" ? /mp4|quicktime|mov/i : /glb|gltf/i;
  let pick = fits(m?.originalSource) ? m.originalSource : null;
  if (!pick) {
    const candidates = (m?.sources || [])
      .filter((s) => fits(s) && want.test(`${s.format || ""} ${s.mimeType || ""}`))
      .sort((a, b) => sizeOf(b) - sizeOf(a));
    pick = candidates[0] || null;
  }
  if (!pick) {
    const any = m?.originalSource || m?.sources?.[0];
    return {
      skip: any && sizeOf(any) > limit
        ? `larger than Shopify's ${Math.round(limit / 1024 / 1024)} MB limit`
        : "no downloadable file",
    };
  }
  const ext = resource === "VIDEO" ? "mp4" : "glb";
  const filename = m.filename || fileKeyFromUrl(pick.url) || `media.${ext}`;
  return {
    url: pick.url,
    filename,
    mimeType: pick.mimeType || (resource === "VIDEO" ? "video/mp4" : "model/gltf-binary"),
    fileSize: sizeOf(pick) || null,
    resource,
  };
}

// Source media the target product doesn't have yet (by mediaKey). Media with
// no key can't be compared and are left alone, so a sync never duplicates.
export function missingMedia(sourceMedia, targetMedia) {
  const have = new Set((targetMedia || []).map(mediaKey).filter(Boolean));
  const out = [];
  for (const m of sourceMedia || []) {
    const k = mediaKey(m);
    if (!k || have.has(k)) continue;
    have.add(k);
    out.push(m);
  }
  return out;
}

// sourceVariants: [{ sku, title, selectedOptions, imageKey }]
// targetVariants: [{ id, sku, title, selectedOptions, hasMedia }]
// targetMedia:    [{ id, key }]
// → [{ variantId, mediaIds: [id] }] for ProductVariantAppendMediaInput.
// Variants are matched by SKU, else by their option values; a target variant
// that already shows an image keeps it.
export function variantMediaPlan(sourceVariants, targetVariants, targetMedia) {
  const mediaByKey = new Map();
  for (const m of targetMedia || []) if (m.key && !mediaByKey.has(m.key)) mediaByKey.set(m.key, m.id);
  const sig = (v) =>
    (v.selectedOptions || [])
      .map((o) => `${o.name}=${o.value}`)
      .sort()
      .join("|") || (v.title ? `title:${v.title}` : "");
  const bySku = new Map();
  const bySig = new Map();
  for (const tv of targetVariants || []) {
    const sku = tv.sku?.trim();
    if (sku && !bySku.has(sku)) bySku.set(sku, tv);
    const s = sig(tv);
    if (s && !bySig.has(s)) bySig.set(s, tv);
  }
  const plan = [];
  const used = new Set();
  for (const sv of sourceVariants || []) {
    if (!sv.imageKey) continue;
    const mediaId = mediaByKey.get(sv.imageKey);
    if (!mediaId) continue;
    const sku = sv.sku?.trim();
    const tv = (sku && bySku.get(sku)) || bySig.get(sig(sv));
    if (!tv || tv.hasMedia || used.has(tv.id)) continue;
    used.add(tv.id);
    plan.push({ variantId: tv.id, mediaIds: [mediaId] });
  }
  return plan;
}

// Sync of an existing product: which missing source media to add now.
// → { add: [source media], linked: n } or { wait: n } when n of the
// product's media are still being processed by Shopify (their file name
// isn't known yet, so a comparison now could add a second copy; the next sync
// checks again).
// links: Map(source media id → product media id) of what earlier syncs added
// for this store pairing. A source media whose added copy is still on the
// product isn't added again even when its name no longer matches (renamed on
// upload), so copies can't pile up run after run — without a cap that would
// also hold back a replaced photo or a product with one extra media item.
// A media that failed processing here still counts as there (adding it again
// would fail the same way and pile up failed copies).
export function mediaToAdd(sourceMedia, targetMedia, links = null) {
  const target = (targetMedia || []).filter(Boolean);
  const pending = target.filter((m) => m.status && m.status !== "READY" && m.status !== "FAILED").length;
  if (pending) return { wait: pending };
  const onProduct = new Set(target.map((m) => m.id).filter(Boolean));
  const have = new Set(target.map(mediaKey).filter(Boolean));
  const add = [];
  let linked = 0;
  for (const m of sourceMedia || []) {
    const k = mediaKey(m);
    if (!k || have.has(k)) continue;
    const t = m.id && links?.get?.(m.id);
    if (t && onProduct.has(t)) {
      linked++;
      continue;
    }
    have.add(k);
    add.push(m);
  }
  return { add, linked };
}

// Which product media one productUpdate(media:) call added, paired with the
// source media it was given. fresh: media nodes in the response that weren't
// on the product before, in order. When their number matches what was sent,
// they pair in order (Shopify appends them as given); otherwise only those
// whose name matches pair, and the rest are not claimed as ours.
// → [{ sourceId, targetId }]
export function pairAddedMedia(sent, fresh) {
  const src = (sent || []).filter(Boolean);
  const got = (fresh || []).filter((n) => n?.id);
  if (src.length && got.length === src.length) {
    return src.map((m, i) => ({ sourceId: m.id || null, targetId: got[i].id }));
  }
  const byKey = new Map();
  for (const n of got) {
    const k = mediaKey(n);
    if (k && !byKey.has(k)) byKey.set(k, n.id);
  }
  const out = [];
  for (const m of src) {
    const k = mediaKey(m);
    const id = k && byKey.get(k);
    if (id) {
      out.push({ sourceId: m.id || null, targetId: id });
      byKey.delete(k);
    }
  }
  return out;
}
