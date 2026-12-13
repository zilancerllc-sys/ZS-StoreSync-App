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
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ONE_SUFFIX = new RegExp(`_${UUID}(?=\\.[a-z0-9]+$)`);
const ALL_SUFFIXES = new RegExp(`(?:_${UUID})+(?=\\.[a-z0-9]+$)`);

export function mediaNameKey(name) {
  const base = String(name || "").toLowerCase();
  if (!base) return null;
  return base.replace(ONE_SUFFIX, "");
}

// The key a media node is matched by across stores.
export function mediaKey(m) {
  const n = mediaName(m);
  return n && !n.startsWith("ext:") ? mediaNameKey(n) : n;
}

// A media node's own name, nothing removed: the lower-case file name, or
// "ext:<url>" for a YouTube/Vimeo link.
export function mediaName(m) {
  if (!m) return null;
  let n = null;
  if (m.mediaContentType === "IMAGE" || m.image) n = fileKeyFromUrl(m.image?.url);
  else if (m.mediaContentType === "EXTERNAL_VIDEO" || m.originUrl) return m.originUrl ? `ext:${m.originUrl}` : null;
  else if (m.filename) n = m.filename;
  return n ? String(n).toLowerCase() : null;
}

function nameForms(name) {
  if (!name) return null;
  const exact = String(name).toLowerCase();
  if (exact.startsWith("ext:")) return { exact, minusOne: exact, loose: exact };
  return { exact, minusOne: exact.replace(ONE_SUFFIX, ""), loose: exact.replace(ALL_SUFFIXES, "") };
}

// Pairs source names with target names, each target used once.
// A target is the same file when its name is the source's name, or the
// source's name plus one "_<uuid>" Shopify added on upload — so a source
// "4_<uuid>.png" (already renamed once on the source store) matches its copy
// "4_<uuid>_<uuid2>.png". Failing that, the names compare with every such
// suffix removed from both (the copy was renamed from an older copy).
// → Map(source index → target index)
export function matchNames(sourceNames, targetNames) {
  const src = (sourceNames || []).map(nameForms);
  const tgt = (targetNames || []).map(nameForms);
  const used = new Set();
  const out = new Map();
  const pass = (same) => {
    src.forEach((s, i) => {
      if (!s || out.has(i)) return;
      const j = tgt.findIndex((t, k) => t && !used.has(k) && same(s, t));
      if (j >= 0) {
        out.set(i, j);
        used.add(j);
      }
    });
  };
  pass((s, t) => t.exact === s.exact);
  pass((s, t) => t.minusOne === s.exact);
  pass((s, t) => t.loose === s.loose);
  return out;
}

// Strict: the target file is the source file itself — the same name, or the
// source's name plus exactly one "_<uuid>" Shopify added on upload. No
// loose pass, so "banner_<uuid>.png" is not "banner.png" (a replaced image
// with the same base name stays different). For single images (collection,
// article), where a wrong match would keep an old picture.
export function sameFileName(sourceName, targetName) {
  const s = nameForms(sourceName);
  const t = nameForms(targetName);
  return !!s && !!t && (t.exact === s.exact || t.minusOne === s.exact);
}

// Source media nodes, one per name (the same file listed twice counts once).
function distinctByName(sourceMedia) {
  const seen = new Set();
  const out = [];
  for (const m of sourceMedia || []) {
    const n = mediaName(m);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(m);
  }
  return out;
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

// Source media the target product doesn't have yet (by name, matchNames).
// Media with no name can't be compared and are left alone, so a sync never
// duplicates.
export function missingMedia(sourceMedia, targetMedia) {
  const src = distinctByName(sourceMedia);
  const matched = matchNames(src.map(mediaName), (targetMedia || []).map(mediaName));
  return src.filter((m, i) => !matched.has(i));
}

// sourceVariants: [{ sku, title, selectedOptions, imageKey, imageId }]
//   imageKey: the variant image's name (mediaName), imageId: its source id
// targetVariants: [{ id, sku, title, selectedOptions, hasMedia }]
// targetMedia:    [{ id, key }] (key: the media's name, mediaName)
// links: Map(source media id → target media id) — MediaLink rows, or the
//   pairs productCreate / productUpdate reported for this product
// → { plan: [{ variantId, mediaIds: [id] }] for ProductVariantAppendMediaInput,
//     unlinked: [{ label, reason: "no-image" | "no-variant" }] }
// Each source image is found by its link first, else by name (matchNames).
// Variants are matched by SKU, else by their option values; a target variant
// that already shows an image keeps it (not counted as unlinked).
export function variantMediaLinks(sourceVariants, targetVariants, targetMedia, links = null) {
  const media = (targetMedia || []).filter((m) => m?.id);
  const onProduct = new Set(media.map((m) => m.id));
  // each distinct source image → target media id
  const images = [];
  const imageIndex = new Map();
  for (const sv of sourceVariants || []) {
    if (!sv.imageKey && !sv.imageId) continue;
    const k = sv.imageId || sv.imageKey;
    if (!imageIndex.has(k)) {
      imageIndex.set(k, images.length);
      images.push({ id: sv.imageId || null, name: sv.imageKey || null });
    }
  }
  const resolved = new Map(); // image index → target media id
  const linkedTargets = new Set();
  images.forEach((im, i) => {
    const t = im.id && links?.get?.(im.id);
    if (t && onProduct.has(t)) {
      resolved.set(i, t);
      linkedTargets.add(t);
    }
  });
  const pending = images.map((im, i) => i).filter((i) => !resolved.has(i));
  const pool = media.filter((m) => !linkedTargets.has(m.id));
  const byName = matchNames(pending.map((i) => images[i].name), pool.map((m) => m.key));
  for (const [pi, ti] of byName) resolved.set(pending[pi], pool[ti].id);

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
  const unlinked = [];
  const used = new Set();
  for (const sv of sourceVariants || []) {
    if (!sv.imageKey && !sv.imageId) continue;
    const label = sv.title || sv.sku || sig(sv) || "variant";
    const mediaId = resolved.get(imageIndex.get(sv.imageId || sv.imageKey));
    const sku = sv.sku?.trim();
    const tv = (sku && bySku.get(sku)) || bySig.get(sig(sv));
    if (!tv) {
      unlinked.push({ label, reason: "no-variant" });
      continue;
    }
    if (tv.hasMedia || used.has(tv.id)) continue;
    if (!mediaId) {
      unlinked.push({ label, reason: "no-image" });
      continue;
    }
    used.add(tv.id);
    plan.push({ variantId: tv.id, mediaIds: [mediaId] });
  }
  return { plan, unlinked };
}

export function variantMediaPlan(sourceVariants, targetVariants, targetMedia, links = null) {
  return variantMediaLinks(sourceVariants, targetVariants, targetMedia, links).plan;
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
// Names compare with matchNames: a copy Shopify renamed "<source name>_<uuid>"
// is the same file, also when the source name already ends in a uuid.
export function mediaToAdd(sourceMedia, targetMedia, links = null) {
  const target = (targetMedia || []).filter(Boolean);
  const pending = target.filter((m) => m.status && m.status !== "READY" && m.status !== "FAILED").length;
  if (pending) return { wait: pending };
  const onProduct = new Set(target.map((m) => m.id).filter(Boolean));
  const src = distinctByName(sourceMedia);
  const matched = matchNames(src.map(mediaName), target.map(mediaName));
  const add = [];
  let linked = 0;
  src.forEach((m, i) => {
    if (matched.has(i)) return;
    const t = m.id && links?.get?.(m.id);
    if (t && onProduct.has(t)) {
      linked++;
      return;
    }
    add.push(m);
  });
  return { add, linked };
}

// Which product media one productUpdate(media:) call added, paired with the
// source media it was given. fresh: media nodes in the response that weren't
// on the product before, in order. When their number matches what was sent,
// they pair in order (Shopify appends them as given); otherwise only those
// whose name matches (matchNames) pair, and the rest are not claimed as ours.
// → [{ sourceId, targetId }]
export function pairAddedMedia(sent, fresh) {
  const src = (sent || []).filter(Boolean);
  const got = (fresh || []).filter((n) => n?.id);
  if (src.length && got.length === src.length) {
    return src.map((m, i) => ({ sourceId: m.id || null, targetId: got[i].id }));
  }
  const matched = matchNames(src.map(mediaName), got.map(mediaName));
  const out = [];
  src.forEach((m, i) => {
    if (matched.has(i)) out.push({ sourceId: m.id || null, targetId: got[matched.get(i)].id });
  });
  return out;
}
