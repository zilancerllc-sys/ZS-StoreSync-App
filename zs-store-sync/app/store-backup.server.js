// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — Store Backup & Restore (server side)
//
//  Backs up the store's OWN products on a schedule (bulk operations), keeps a
//  new version only when a product changed, copies product images, notices
//  deleted products (products/delete webhook + a diff after every run), emails
//  the owner when many vanish at once, and restores any saved version.
//
//  Postgres holds only an index (Supabase free plan); snapshot bodies, stock
//  sheets and image copies live in R2 (lib/backup-store.server.js).
//  The pure parts are in lib/store-backup-core.js.
// ═════════════════════════════════════════════════════════════════════════════
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import { gql, sleep } from "./migrator.server";
import { classifyGqlError } from "./lib/gql-errors.js";
import { forgetPairsOf } from "./lib/product-links.server.js";
import { refreshingAdmin } from "./lib/refreshing-admin.js";
import { backupStore } from "./lib/backup-store.server.js";
import { forEachGrouped } from "./lib/bulk-jsonl-join.js";
import { isCompShop } from "./credits.server";
import { sendEmail, esc, APP_NAME } from "./notify.server";
import {
  backupPlan,
  nextBackupAt,
  PURGE_GRACE_DAYS,
  DELETE_ALERT,
  MANUAL_BACKUP_COOLDOWN_MS,
  STOCK_SHEET_DAYS,
  shopPrefix,
  versionKey,
  stockKey,
  imageKey,
  packJson,
  unpackJson,
  urlPath,
  fileNameOf,
  cleanFileName,
  srcKeyOf,
  productsBulkQuery,
  COLLECTIONS_BULK_QUERY,
  STOCK_BULK_QUERY,
  BARCODES_BULK_QUERY,
  createProductAssembler,
  createCollectionIndex,
  createStockIndex,
  createBarcodeIndex,
  sheetsFor,
  SHEETS_KEPT_PER_DELETION,
  tombstoneKey,
  isProductGid,
  normalizeProduct,
  snapshotHash,
  skusOf,
  diffSnapshots,
  changedFields,
  productSetInput,
  matchLiveVariants,
  leaveOut,
  withoutFields,
  fallbackNote,
  shouldAlert,
  purgeAfterFor,
} from "./lib/store-backup-core.js";

const BOOTED_AT = new Date(Date.now() - process.uptime() * 1000);

const adminFor = (shop) => refreshingAdmin(() => unauthenticated.admin(shop));
const errs = (list) =>
  (list || []).map((e) => (e.field ? `${[].concat(e.field).join(".")}: ${e.message}` : e.message)).join(" | ").slice(0, 400);
const short = (e) => String(e?.message || e).slice(0, 300);

// The plan the backup rules follow: comp stores are Pro, a frozen subscription
// counts as Free (same as getUsage, without its side effects).
export function effectivePlan(sub, shop) {
  if (isCompShop(shop)) return "pro";
  if (!sub || sub.status === "frozen") return "free";
  // a scheduled downgrade whose paid period is over (getUsage applies it
  // lazily, only when the merchant opens the app)
  if (sub.pendingPlan && sub.lockedUntil && Date.now() >= new Date(sub.lockedUntil).getTime()) return sub.pendingPlan;
  return sub.plan || "free";
}
async function planOf(shop) {
  const sub = await db.subscription.findUnique({ where: { shop } });
  return effectivePlan(sub, shop);
}

// ─── Bulk operations ─────────────────────────────────────────────────────────
const M_BULK = `#graphql
  mutation BackupBulkRun($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status }
      userErrors { field message code }
    }
  }`;
const Q_BULK = `#graphql
  query BackupBulkStatus($id: ID!) {
    node(id: $id) {
      ... on BulkOperation { id status errorCode objectCount fileSize url partialDataUrl }
    }
  }`;

const BULK_MAX_MS = 3 * 60 * 60 * 1000;
const NO_ROOM = "There was no room for this store's list on the backup server just now. Nothing was changed; the backup is tried again on its own.";
const BULK_TMP = "zs-bulk-";

async function countLines(file) {
  let n = 0;
  let last = 10;
  for await (const chunk of fs.createReadStream(file)) {
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) n++;
    last = chunk[chunk.length - 1];
  }
  return last === 10 ? n : n + 1;
}

// Lists left by a run whose server stopped. One backup runs at a time, so at
// the start of a run an older file belongs to nobody.
async function sweepBulkFiles() {
  const dir = os.tmpdir();
  for (const name of await fs.promises.readdir(dir).catch(() => [])) {
    const made = name.startsWith(BULK_TMP) ? Number(name.slice(BULK_TMP.length).split("-")[0]) : NaN;
    if (made < BOOTED_AT.getTime()) await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
  }
}

// Runs one bulk query and feeds every JSONL line to onLine, each top-level
// object followed by its children (and theirs).
// → { objects, orphans } (orphans: child lines whose parent never came)
// Throws before the first line is handed on when the file is cut off: a
// product without its last variants would be saved as its newest version.
export async function runBulk(admin, query, onLine) {
  let op = null;
  for (let attempt = 1; ; attempt++) {
    const d = await gql(admin, M_BULK, { query });
    const ue = d?.bulkOperationRunQuery?.userErrors || [];
    if (!ue.length && d?.bulkOperationRunQuery?.bulkOperation) {
      op = d.bulkOperationRunQuery.bulkOperation;
      break;
    }
    // another bulk query on this store (ours or another app's): wait for it
    if (attempt < 40 && ue.some((e) => /already in progress|in progress|limit/i.test(e.message))) {
      await sleep(30 * 1000);
      continue;
    }
    throw new Error(`bulk query refused: ${errs(ue) || "no operation returned"}`);
  }
  const started = Date.now();
  let wait = 2000;
  let node;
  for (;;) {
    await sleep(wait);
    wait = Math.min(wait * 1.5, 15000);
    const d = await gql(admin, Q_BULK, { id: op.id });
    node = d?.node;
    if (!node) throw new Error("bulk operation disappeared");
    if (node.status === "COMPLETED") break;
    if (["FAILED", "CANCELED", "CANCELLED", "EXPIRED"].includes(node.status)) {
      throw new Error(`bulk operation ${node.status.toLowerCase()}${node.errorCode ? ` (${node.errorCode})` : ""}`);
    }
    if (Date.now() - started > BULK_MAX_MS) throw new Error("bulk operation took over 3 hours");
  }
  const wanted = Number(node.objectCount) || 0;
  if (!node.url) {
    if (wanted) throw new Error("Shopify gave no file for what it read");
    return { objects: 0, orphans: 0 };
  }
  // Saved to a temp file before processing: copying images slows the reader
  // down, and Shopify's download link would otherwise stay open for hours on a
  // big first run, where one dropped connection fails the whole backup.
  const tmp = path.join(os.tmpdir(), `${BULK_TMP}${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(node.url);
        if (!res.ok || !res.body) throw new Error(`bulk result download ${res.status}`);
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
        // Shopify says how large the file is and how many lines it has: one
        // that is short of both is cut off.
        const size = (await fs.promises.stat(tmp)).size;
        if (wanted && size < (Number(node.fileSize) || Infinity) && (await countLines(tmp)) < wanted) {
          throw new Error("the list Shopify sent was cut off");
        }
        break;
      } catch (err) {
        if (err?.code === "ENOSPC") throw new Error(NO_ROOM);
        if (attempt >= 3) throw err;
        await sleep(10 * 1000 * attempt);
      }
    }
    // Lines grouped parent-first whatever order the file has (bulk output
    // without groupObjects gives no order guarantee).
    return await forEachGrouped(tmp, onLine);
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

// ─── Small queries ───────────────────────────────────────────────────────────
const Q_SHOP = `#graphql
  query BackupShop {
    shop { email contactEmail name myshopifyDomain }
    publications(first: 50) { nodes { id } }
  }`;
const Q_LOCATIONS = `#graphql
  query BackupLocations($cursor: String) {
    locations(first: 100, after: $cursor, includeInactive: false) {
      pageInfo { hasNextPage endCursor }
      nodes { id isActive }
    }
  }`;
const Q_CUSTOM_COLLECTIONS = `#graphql
  query BackupCollections($cursor: String) {
    collections(first: 250, after: $cursor, query: "collection_type:custom") {
      pageInfo { hasNextPage endCursor }
      nodes { id }
    }
  }`;
const Q_PRODUCT_LIVE = `#graphql
  query BackupLiveProduct($id: ID!) {
    product(id: $id) {
      id handle title descriptionHtml vendor productType tags status templateSuffix
      isGiftCard giftCardTemplateSuffix requiresSellingPlan
      seo { title description }
      category { id }
      options { name position values }
      variants(first: 250) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id title position sku price compareAtPrice taxable inventoryPolicy
          barcodes(first: 20) { nodes { value type } }
          selectedOptions { name value }
          image { url }
          inventoryItem {
            tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode
            unitCost { amount }
            measurement { weight { value unit } }
          }
          metafields(first: 100) { pageInfo { hasNextPage endCursor } nodes { namespace key type value } }
        }
      }
      media(first: 250) {
        nodes {
          id mediaContentType alt
          ... on MediaImage { image { url } }
          ... on ExternalVideo { originUrl }
        }
      }
      metafields(first: 200) { pageInfo { hasNextPage endCursor } nodes { namespace key type value } }
      collections(first: 250) { nodes { id handle title ruleSet { appliedDisjunctively } } }
      resourcePublications(first: 50, onlyPublished: true) { nodes { publication { id } } }
    }
  }`;
const Q_COUNTS = `#graphql
  query BackupCounts {
    productsCount(limit: null) { count }
    collectionsCount(limit: null, query: "collection_type:custom") { count }
  }`;
// Is there really one? Asked when a list is empty although the count isn't.
const Q_ANY = `#graphql
  query BackupAny {
    products(first: 1) { nodes { id } }
  }`;
const Q_COLLECTIONS = `#graphql
  query BackupCollectionList($cursor: String) {
    collections(first: 250, after: $cursor, query: "collection_type:custom") {
      pageInfo { hasNextPage endCursor }
      nodes { id handle title productsCount { count } }
    }
  }`;
const Q_COLLECTION_PRODUCTS = `#graphql
  query BackupCollectionProducts($id: ID!, $cursor: String) {
    collection(id: $id) { products(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id } } }
  }`;
async function* pageNodes(admin, query, variables, connOf) {
  let cursor = null;
  do {
    const c = connOf(await gql(admin, query, { ...variables, cursor }));
    if (!c?.nodes) throw new Error("Shopify sent an incomplete answer");
    yield* c.nodes;
    cursor = c.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null;
  } while (cursor);
}
const Q_STILL_THERE = `#graphql
  query BackupStillThere($ids: [ID!]!) {
    nodes(ids: $ids) { id }
  }`;
const Q_BY_HANDLE = `#graphql
  query BackupByHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) { id title createdAt }
  }`;
const M_PRODUCT_SET = `#graphql
  mutation BackupRestoreSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(input: $input, synchronous: true, identifier: $identifier) {
      product { id }
      userErrors { field message code }
    }
  }`;
const M_PUBLISH = `#graphql
  mutation BackupRestorePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }`;

// Follow-up pages for a live product with more than 250 variants or more
// metafields than the first page holds. Without them an in-place restore would
// send the missing variants without an id, and productSet would recreate them
// with new ids and no stock.
const Q_LIVE_VARIANTS = `#graphql
  query BackupLiveVariants($id: ID!, $cursor: String) {
    product(id: $id) {
      variants(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id title position sku price compareAtPrice taxable inventoryPolicy
          barcodes(first: 20) { nodes { value type } }
          selectedOptions { name value }
          image { url }
          inventoryItem {
            tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode
            unitCost { amount }
            measurement { weight { value unit } }
          }
          metafields(first: 100) { pageInfo { hasNextPage endCursor } nodes { namespace key type value } }
        }
      }
    }
  }`;
const Q_LIVE_PRODUCT_MF = `#graphql
  query BackupLiveProductMetafields($id: ID!, $cursor: String) {
    product(id: $id) {
      metafields(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { namespace key type value } }
    }
  }`;
const Q_LIVE_VARIANT_MF = `#graphql
  query BackupLiveVariantMetafields($id: ID!, $cursor: String) {
    productVariant(id: $id) {
      metafields(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { namespace key type value } }
    }
  }`;

async function restOfConnection(first, fetchPage) {
  const nodes = [...(first?.nodes || [])];
  let info = first?.pageInfo;
  while (info?.hasNextPage) {
    const page = await fetchPage(info.endCursor);
    // The product vanished between pages. A short list would make an in-place
    // restore re-create the missing variants (new ids, no stock): fail instead.
    if (!page) throw new Error("the product changed while it was being read; try again");
    nodes.push(...(page.nodes || []));
    info = page.pageInfo;
  }
  return nodes;
}

// The live product, normalised like a backup snapshot.
// null ONLY when Shopify answered and the product doesn't exist. Any error
// (network, throttling, 5xx) is thrown: treating it as "gone" would re-create
// a product that still exists (a duplicate when the version's handle differs)
// or skip it with a wrong reason.
async function liveSnapshot(admin, gid) {
  // a moved history (product replaced by a restore) has no live product
  if (!isProductGid(gid)) return null;
  const d = await gql(admin, Q_PRODUCT_LIVE, { id: gid });
  const p = d?.product;
  if (!p) return null;
  const variantNodes = await restOfConnection(p.variants, async (cursor) =>
    (await gql(admin, Q_LIVE_VARIANTS, { id: gid, cursor }))?.product?.variants);
  const variants = [];
  for (const v of variantNodes) {
    const metafields = await restOfConnection(v.metafields, async (cursor) =>
      (await gql(admin, Q_LIVE_VARIANT_MF, { id: v.id, cursor }))?.productVariant?.metafields);
    variants.push({ ...v, metafields });
  }
  const raw = {
    ...p,
    variants,
    media: p.media?.nodes || [],
    metafields: await restOfConnection(p.metafields, async (cursor) =>
      (await gql(admin, Q_LIVE_PRODUCT_MF, { id: gid, cursor }))?.product?.metafields),
  };
  const collections = (p.collections?.nodes || []).filter((c) => !c.ruleSet);
  const snap = normalizeProduct(raw, { collections });
  // the live read is not a bulk query, so channels come from resourcePublications
  snap.publications = (p.resourcePublications?.nodes || []).map((r) => r.publication?.id).filter(Boolean).sort();
  return {
    snap,
    variantIds: new Set(raw.variants.map((v) => v.id)),
    mediaIds: new Set(raw.media.map((m) => m.id)),
    // for matching a saved variant whose id is no longer live (matchLiveVariants)
    variants: raw.variants.map((v) => ({ id: v.id, selectedOptions: v.selectedOptions || [], sku: v.sku || "" })),
  };
}

// ─── One backup run ──────────────────────────────────────────────────────────
// A running backup touches heartbeatAt every RUN_HEARTBEAT_MS (and between
// phases). One whose heartbeat (or start, for rows from before the heartbeat)
// is older than RUN_STALE_MS belongs to a machine that stopped: it is closed
// as failed so the next backup and "Back up now" aren't blocked for hours.
const RUN_HEARTBEAT_MS = 60 * 1000;
const RUN_STALE_MS = 30 * 60 * 1000;
// One from before this server started can't be its own: a few missed
// heartbeats are enough.
const ORPHAN_MS = 3 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
async function failStaleRuns(shop) {
  const stale = new Date(Date.now() - RUN_STALE_MS);
  const quiet = {
    ...(shop ? { shop } : {}),
    status: "running",
    OR: [
      { heartbeatAt: { lt: stale } },
      { heartbeatAt: null, startedAt: { lt: stale } },
      { startedAt: { lt: BOOTED_AT }, heartbeatAt: { lt: new Date(Date.now() - ORPHAN_MS) } },
    ],
  };
  const dead = await db.backupRun.findMany({ where: quiet, select: { id: true, shop: true } });
  for (const run of dead) {
    const closed = await db.backupRun.updateMany({
      where: { ...quiet, id: run.id },
      data: { status: "failed", finishedAt: new Date(), error: "interrupted (server restarted)" },
    });
    if (closed.count === 1) await retrySoon(run.shop, run.id, 0);
  }
}
// The next backup can be a day away. After one that failed or was cut off, one
// more is made soon; when that fails too, the usual time is kept.
async function retrySoon(shop, runId, wait = RETRY_MS) {
  const before = await db.backupRun.findFirst({
    where: { shop, id: { not: runId } },
    orderBy: { startedAt: "desc" },
    select: { status: true, startedAt: true },
  });
  if (before?.status === "failed" && Date.now() - new Date(before.startedAt) < 24 * 3600 * 1000) return;
  const at = new Date(Date.now() + wait);
  await db.storeBackup.updateMany({ where: { shop, enabled: true, nextRunAt: { gt: at } }, data: { nextRunAt: at } });
}
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
// Four products are copied at once. Small images may share the memory; one
// that is large (or doesn't say) waits until no other large one is held.
const IMAGE_SMALL_BYTES = 4 * 1024 * 1024;
let largeTurn = Promise.resolve();
async function readImage(res) {
  const declared = Number(res.headers.get("content-length") || 0);
  const tooLarge = () => new Error("image over 25 MB");
  if (declared > IMAGE_MAX_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const parts = [];
  let size = 0;
  if (res.body) {
    for await (const part of res.body) {
      size += part.byteLength;
      if (size > IMAGE_MAX_BYTES) throw tooLarge();
      parts.push(part);
    }
  }
  return Buffer.concat(parts);
}
async function inTurn(large, fn) {
  if (!large) return fn();
  const before = largeTurn;
  let done;
  largeTurn = new Promise((r) => (done = r));
  await before;
  try {
    return await fn();
  } finally {
    done();
  }
}
// an image server that stops answering must not hold up a backup or a restore
const IMAGE_TIMEOUT_MS = 90 * 1000;

// Copies product images to storage, each file once. bySrc / bySha: what is
// there already (source key / content hash → storage key). → (src) => key
function imageCopier(shop, store, { bySrc, bySha, onStored = () => {} }) {
  return async (src) => {
    const sk = srcKeyOf(src);
    if (bySrc.has(sk)) return bySrc.get(sk);
    const open = async () => {
      const r = await fetch(src.startsWith("http") ? src : `https:${src}`, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`image ${r.status}`);
      return r;
    };
    let res = await open();
    const large = !(Number(res.headers.get("content-length")) <= IMAGE_SMALL_BYTES);
    if (large) await res.body?.cancel().catch(() => {});
    const { sha, key, bytes } = await inTurn(large, async () => {
      if (large) res = await open();
      const buf = await readImage(res);
      const sum = createHash("sha256").update(buf).digest("hex");
      let at = bySha.get(sum);
      if (!at) {
        at = imageKey(shop, sum, cleanFileName(fileNameOf(src)));
        await store.put(at, buf, res.headers.get("content-type") || "application/octet-stream");
        bySha.set(sum, at);
        onStored(buf.length);
      }
      return { sha: sum, key: at, bytes: buf.length };
    });
    try {
      await db.backupImage.upsert({
        where: { shop_srcKey: { shop, srcKey: sk } },
        update: {},
        create: { shop, srcKey: sk, sha256: sha, r2Key: key, bytes },
      });
    } catch (err) {
      // Two products sharing this image copied it at the same time (4 run in
      // parallel) and the other one's row won the insert race: Prisma's upsert
      // isn't atomic. Same bytes, same row — fine, keep going.
      if (err?.code !== "P2002") throw err;
    }
    bySrc.set(sk, key);
    return key;
  };
}

// Keeps what a product has right now as a version of its own, before a restore
// overwrites it: "restore" can then be undone like any other change. Throws
// when it can't be saved. An image that can't be copied doesn't stop it (its
// link is kept, like in a normal backup). → a note, or ""
async function keepLiveVersion(shop, snap) {
  const gid = snap.id;
  const hash = snapshotHash(snap);
  const latest = await db.productVersion.findFirst({
    where: { shop, productGid: gid },
    orderBy: { capturedAt: "desc" },
    select: { hash: true },
  });
  if (latest?.hash === hash) return "";
  const store = backupStore();
  const srcs = snap.media.filter((m) => m.type === "IMAGE" && m.src);
  let missed = 0;
  if (srcs.length) {
    const rows = await db.backupImage.findMany({
      where: { shop, srcKey: { in: srcs.map((m) => srcKeyOf(m.src)) } },
      select: { srcKey: true, r2Key: true },
    });
    const copy = imageCopier(shop, store, { bySrc: new Map(rows.map((r) => [r.srcKey, r.r2Key])), bySha: new Map() });
    for (const m of srcs) {
      try {
        m.key = await copy(m.src);
      } catch {
        missed++;
      }
    }
  }
  const body = packJson(snap);
  const key = versionKey(shop, gid, hash);
  await store.put(key, body, "application/gzip");
  const now = new Date();
  await db.productVersion.create({ data: { shop, productGid: gid, hash, r2Key: key, bytes: body.length, capturedAt: now } });
  const fields = { latestHash: hash, lastChangedAt: now };
  const known = await db.backupProduct.updateMany({
    where: { shop, productGid: gid },
    data: { ...fields, versionCount: { increment: 1 } },
  });
  if (!known.count) {
    await db.backupProduct.create({
      data: {
        shop,
        productGid: gid,
        handle: snap.handle,
        title: snap.title.slice(0, 255),
        skus: skusOf(snap) || null,
        status: snap.status,
        lastSeenAt: now,
        imageCount: srcs.length,
        ...fields,
      },
    });
  }
  return missed ? `${missed} image(s) it had before couldn't be copied` : "";
}

async function pool(limit) {
  const running = new Set();
  return {
    async add(fn) {
      while (running.size >= limit) await Promise.race(running);
      const p = Promise.resolve()
        .then(fn)
        .finally(() => running.delete(p));
      running.add(p);
    },
    async drain() {
      await Promise.all([...running]);
    },
  };
}

// → { status, summary }
export async function runBackup(shop, { trigger = "schedule" } = {}) {
  const store = backupStore();
  if (!store) return { status: "skipped", summary: "backup storage is not configured" };
  const plan = await planOf(shop);
  const rules = backupPlan(plan);
  if (!rules) return { status: "skipped", summary: "plan has no backups" };

  // a run left "running" by a machine that died
  await failStaleRuns(shop);
  await sweepBulkFiles();
  let run;
  try {
    run = await db.backupRun.create({ data: { shop, trigger, heartbeatAt: new Date() } });
  } catch (err) {
    if (err?.code === "P2002") return { status: "skipped", summary: "a backup is already running" };
    throw err;
  }
  const beat = () =>
    db.backupRun.updateMany({ where: { id: run.id, status: "running" }, data: { heartbeatAt: new Date() } }).catch(() => {});
  const beatTimer = setInterval(beat, RUN_HEARTBEAT_MS);
  beatTimer.unref?.();

  // The run's own start time (not a fresh clock read): deletions found by this
  // run are stamped with it, and stock-sheet choice relies on "deleted at R's
  // start" meaning "not in R's sheet" (sheetsFor).
  const startedAt = run.startedAt;
  const stats = { productsSeen: 0, newVersions: 0, imagesStored: 0, bytesStored: 0, deletedFound: 0, overCap: 0, failed: 0 };
  const problems = [];
  try {
    const admin = adminFor(shop);
    const info = await gql(admin, Q_SHOP);
    const pubIds = (info?.publications?.nodes || []).map((n) => n.id);
    const alertEmail = info?.shop?.contactEmail || info?.shop?.email || null;

    // what we already hold for this store
    const known = new Map(
      (
        await db.backupProduct.findMany({
          where: { shop },
          select: { id: true, productGid: true, latestHash: true, deletedAt: true },
        })
      ).map((r) => [r.productGid, r]),
    );
    const images = await db.backupImage.findMany({ where: { shop }, select: { srcKey: true, sha256: true, r2Key: true } });
    const bySrc = new Map(images.map((i) => [i.srcKey, i.r2Key]));
    const bySha = new Map(images.map((i) => [i.sha256, i.r2Key]));

    // What the store itself says it has. A bulk read that comes back empty or
    // short says nothing about what was deleted, and a version saved without a
    // product's collections would be worse than the one before it.
    const counts = async () => {
      const d = await gql(admin, Q_COUNTS);
      return { products: d?.productsCount?.count ?? 0, collections: d?.collectionsCount?.count ?? 0 };
    };
    const before = await counts();
    const noProducts = async () => (await gql(admin, Q_ANY))?.products?.nodes?.length === 0;

    // 1) manual collections → membership per product. What is missing by
    // Shopify's own counts is read once more, page by page: the list can be
    // short, and the count can be wrong for a long time (then it is only said).
    const cols = createCollectionIndex();
    await runBulk(admin, COLLECTIONS_BULK_QUERY, (o) => cols.push(o));
    await beat();
    const fewer = async () => cols.collections.size < before.collections && Math.min(before.collections, (await counts()).collections) - cols.collections.size;
    let colsNote = "";
    if ((await fewer()) > 0 || cols.short().length) {
      const known = new Set(cols.collections.keys());
      for await (const c of pageNodes(admin, Q_COLLECTIONS, {}, (d) => d?.collections)) cols.push(c);
      for (const id of new Set([...cols.short(), ...[...cols.collections.keys()].filter((x) => !known.has(x))])) {
        for await (const p of pageNodes(admin, Q_COLLECTION_PRODUCTS, { id }, (d) => d && (d.collection ? d.collection.products : { nodes: [] }))) cols.push({ id: p.id, __parentId: id });
        await beat();
      }
      const missing = await fewer();
      const short = cols.short().length;
      colsNote = [
        missing > 0 && `Shopify counts ${missing} more collection(s) than it lists`,
        short && `${short} collection(s) list fewer products than Shopify counts in them`,
      ].filter(Boolean).join(", ");
    }

    // 1b) every barcode of every variant (`barcode` alone is deprecated and
    // holds only one). A failed read fails the run: going on without it would
    // save a new version of each multi-barcode product with its extra barcodes
    // missing.
    const barcodes = createBarcodeIndex();
    const barcodeRead = await runBulk(admin, BARCODES_BULK_QUERY, (o) => barcodes.push(o));
    if (!barcodeRead.objects && before.products && (await noProducts())) before.products = 0; // only the count is behind
    if (!barcodeRead.objects && before.products) {
      throw new Error("Shopify's list of barcodes came back empty. Nothing was changed; the backup is tried again on its own.");
    }
    const barcodeOrphans = barcodes.end().orphans + barcodeRead.orphans;
    if (barcodeOrphans) problems.push(`${barcodeOrphans} barcode line(s) couldn't be matched to a variant`);
    await beat();

    // 2) products
    const copyImage = imageCopier(shop, store, {
      bySrc,
      bySha,
      onStored: (bytes) => {
        stats.imagesStored++;
        stats.bytesStored += bytes;
      },
    });

    const seen = new Set();
    const unchanged = [];
    const work = await pool(4);
    let kept = 0;
    const handle = async (raw) => {
      for (const v of raw.variants || []) {
        const list = barcodes.byVariant.get(v.id);
        if (list) v.barcodes = list;
      }
      const snap = normalizeProduct(raw, { collections: cols.byProduct.get(raw.id) || [], pubIds });
      for (const m of snap.media) {
        if (m.type !== "IMAGE" || !m.src) continue;
        try {
          m.key = await copyImage(m.src);
        } catch (err) {
          problems.push(`${snap.handle}: image ${fileNameOf(m.src)} not copied (${short(err)})`);
        }
      }
      const hash = snapshotHash(snap);
      const prev = known.get(snap.id);
      const now = new Date();
      if (prev && prev.latestHash === hash && !prev.deletedAt) {
        unchanged.push(snap.id);
        return;
      }
      const body = packJson(snap);
      const key = versionKey(shop, snap.id, hash);
      await store.put(key, body, "application/gzip");
      await db.productVersion.create({ data: { shop, productGid: snap.id, hash, r2Key: key, bytes: body.length, capturedAt: now } });
      const fields = {
        handle: snap.handle,
        title: snap.title.slice(0, 255),
        skus: skusOf(snap) || null,
        status: snap.status,
        latestHash: hash,
        lastSeenAt: now,
        lastChangedAt: now,
        imageCount: snap.media.filter((m) => m.type === "IMAGE").length,
      };
      // Seen in this read, so a deletion recorded BEFORE the run is cleared.
      // One recorded after the run started (the delete webhook came in after
      // the bulk read had the product) is real: keep it, or the product drops
      // off the Deleted list until the next run.
      const live = await db.backupProduct.updateMany({
        where: { shop, productGid: snap.id, OR: [{ deletedAt: null }, { deletedAt: { lt: startedAt } }] },
        data: { ...fields, deletedAt: null, deletedVia: null, versionCount: { increment: 1 } },
      });
      if (!live.count) {
        const stillDeleted = await db.backupProduct.updateMany({
          where: { shop, productGid: snap.id },
          data: { ...fields, versionCount: { increment: 1 } },
        });
        if (!stillDeleted.count) {
          try {
            await db.backupProduct.create({ data: { shop, productGid: snap.id, ...fields } });
          } catch (err) {
            if (err?.code !== "P2002") throw err;
            // created meanwhile (restore moved a history onto this id): update it
            await db.backupProduct.updateMany({ where: { shop, productGid: snap.id }, data: { ...fields, versionCount: { increment: 1 } } });
          }
        }
      }
      stats.newVersions++;
      stats.bytesStored += body.length;
    };

    // Everything Shopify has of this product? Asked for the last one of the
    // list: if the list ended too soon, a version without its last variants or
    // images would be saved, and restoring that would remove them.
    const whole = async (raw) => {
      const live = await liveSnapshot(admin, raw.id);
      const size = (s) => s.variants.length + s.media.length + s.metafields.length + s.variants.reduce((n, v) => n + v.metafields.length, 0);
      if (live && size(normalizeProduct(raw, { collections: [], pubIds })) < size(live.snap)) throw new Error("it came back incomplete; its last saved version is kept");
    };
    const asm = createProductAssembler(async (raw, last) => {
      stats.productsSeen++;
      seen.add(raw.id);
      if (kept >= rules.maxProducts) {
        stats.overCap++;
        return;
      }
      kept++;
      await work.add(() =>
        (last ? whole(raw).then(() => handle(raw)) : handle(raw)).catch((err) => {
          stats.failed++;
          problems.push(`${raw.handle || raw.id}: ${short(err)}`);
        }),
      );
    });
    const productRead = await runBulk(admin, productsBulkQuery(pubIds), (o) => asm.push(o));
    const orphans = (await asm.end()).orphans + productRead.orphans;
    await work.drain();
    await beat();

    for (let i = 0; i < unchanged.length; i += 500) {
      await db.backupProduct.updateMany({
        where: { shop, productGid: { in: unchanged.slice(i, i + 500) } },
        data: { lastSeenAt: startedAt },
      });
    }

    // 3) deleted since the last run: held, not deleted yet, not read now, and
    // Shopify, asked for each of them, has no such product. Products it still
    // has were missing from the read.
    const missing = [...known.values()].filter((r) => !r.deletedAt && !seen.has(r.productGid)).map((r) => r.productGid);
    const gone = [];
    let unread = 0;
    for (let i = 0; i < missing.length; i += 100) {
      const ids = missing.slice(i, i + 100);
      const asked = ids.filter(isProductGid);
      const nodes = asked.length ? (await gql(admin, Q_STILL_THERE, { ids: asked }))?.nodes : [];
      if (!Array.isArray(nodes)) throw new Error("couldn't check which products were deleted");
      const there = new Set(nodes.filter(Boolean).map((n) => n.id));
      unread += there.size;
      gone.push(...ids.filter((id) => !there.has(id)));
    }
    const sure = unread;
    // products never backed up before can be missing too
    if (seen.size < before.products) unread = Math.max(unread, Math.min(before.products, (await counts()).products) - seen.size);
    // The count can be the one that is wrong, for a long time. Nothing known is
    // missing and the run before this one read exactly as many: then it is.
    let countNote = "";
    if (unread > 0 && !sure && !orphans) {
      const lastRun = await db.backupRun.findFirst({
        where: { shop, id: { not: run.id }, status: { not: "running" } }, orderBy: { startedAt: "desc" }, select: { productsSeen: true },
      });
      if (seen.size ? lastRun?.productsSeen === seen.size : await noProducts()) {
        countNote = `Shopify counts ${unread} more product(s) than it lists`;
        unread = 0;
      }
    }
    if (!orphans) {
      for (let i = 0; i < gone.length; i += 500) {
        await db.backupProduct.updateMany({
          where: { shop, productGid: { in: gone.slice(i, i + 500) }, deletedAt: null },
          data: { deletedAt: startedAt, deletedVia: "check", restoredAt: null, restoredAs: null },
        });
      }
      stats.deletedFound = gone.length;
    } else {
      problems.push(`${orphans} line(s) of the product read couldn't be matched; deletions not checked this time`);
    }

    await beat();
    // 4) stock levels, one sheet per run (used when re-creating a product)
    let sKey = null;
    let noStock = false;
    try {
      const stock = createStockIndex();
      const read = await runBulk(admin, STOCK_BULK_QUERY, (o) => stock.push(o));
      if (!read.objects && seen.size) throw new Error("Shopify sent no stock levels");
      sKey = stockKey(shop, run.id);
      const body = packJson(stock.sheet);
      await store.put(sKey, body, "application/gzip");
      stats.bytesStored += body.length;
      // saved at once: if the final update below fails, the sheet still
      // belongs to this run (found by restores, pruned later)
      await db.backupRun.update({ where: { id: run.id }, data: { stockKey: sKey } });
    } catch (err) {
      noStock = true;
      problems.push(`Stock levels were not saved this time (${short(err)}). A product restored from this backup gets the stock of an earlier one.`);
    }

    if (unread > 0) {
      problems.unshift(`Shopify's product list came back incomplete: ${unread} product(s) were missing from it. Their last saved versions are kept. The backup is tried again on its own.`);
    }
    // nothing at all could be saved, or products we know never came: not a
    // good backup (a count that is a little off can be products made or
    // removed during the read)
    const status =
      (stats.failed && stats.failed === kept) || sure > 0 || unread > Math.max(5, seen.size * 0.05) || (unread > 0 && !seen.size)
        ? "failed"
        : stats.failed || unread > 0 || noStock
          ? "partial"
          : "ok";
    const summary =
      `${stats.productsSeen} products checked, ${stats.newVersions} new version(s), ${stats.imagesStored} new image(s)` +
      (stats.deletedFound ? `, ${stats.deletedFound} deleted since last backup` : "") +
      (stats.overCap ? `, ${stats.overCap} over the plan's ${rules.maxProducts}-product limit` : "") +
      (stats.failed ? `, ${stats.failed} failed` : "") +
      (unread > 0 ? `, ${unread} missing from Shopify's list` : "") +
      (noStock ? ", stock levels not saved" : "") +
      [countNote, colsNote].map((x) => x && `, ${x}`).join("");
    await db.backupRun.update({
      where: { id: run.id },
      data: {
        status,
        finishedAt: new Date(),
        productsSeen: stats.productsSeen,
        newVersions: stats.newVersions,
        imagesStored: stats.imagesStored,
        bytesStored: BigInt(stats.bytesStored),
        deletedFound: stats.deletedFound,
        stockKey: sKey,
        summary,
        error: problems.length ? problems.slice(0, 20).join("\n").slice(0, 4000) : null,
      },
    });
    await db.storeBackup.update({
      where: { shop },
      data: {
        lastRunAt: startedAt,
        ...(status === "failed" ? {} : { lastOkAt: new Date(), lastFailAlertAt: null }),
        lastStatus: status,
        lastSummary: summary,
        lastError: problems[0] || null,
        productCount: stats.productsSeen + Math.max(0, unread),
        overCap: stats.overCap,
        ...(alertEmail ? { alertEmail } : {}),
      },
    });
    if (status === "failed") await retrySoon(shop, run.id).catch(() => {});
    await pruneStockSheets(shop).catch(() => {});
    return { status, summary };
  } catch (err) {
    const msg = short(err);
    await db.backupRun.update({ where: { id: run.id }, data: { status: "failed", finishedAt: new Date(), error: msg } }).catch(() => {});
    await db.storeBackup
      .update({ where: { shop }, data: { lastRunAt: startedAt, lastStatus: "failed", lastError: msg } })
      .catch(() => {});
    await retrySoon(shop, run.id).catch(() => {});
    return { status: "failed", summary: msg };
  } finally {
    clearInterval(beatTimer);
  }
}

// Stock sheets older than STOCK_SHEET_DAYS go, except the newest one.
async function pruneStockSheets(shop) {
  const cutoff = new Date(Date.now() - STOCK_SHEET_DAYS * 24 * 3600 * 1000);
  const latest = await db.backupRun.findFirst({
    where: { shop, stockKey: { not: null } },
    orderBy: { startedAt: "desc" },
    select: { id: true },
  });
  const old = await db.backupRun.findMany({
    where: { shop, stockKey: { not: null }, startedAt: { lt: cutoff }, ...(latest ? { id: { not: latest.id } } : {}) },
    select: { id: true, stockKey: true },
  });
  if (!old.length) return;
  // a deleted product's stock lives in the newest sheet taken before it went;
  // keep those sheets while the product can still be restored
  const all = await db.backupRun.findMany({
    where: { shop, stockKey: { not: null } },
    orderBy: { startedAt: "desc" },
    select: { id: true, startedAt: true },
  });
  const deleted = await db.backupProduct.findMany({ where: { shop, deletedAt: { not: null } }, select: { deletedAt: true } });
  const needed = new Set();
  // the same choice a restore makes (sheetsFor): only sheets taken strictly
  // before the deletion can hold the product
  for (const d of deleted) {
    for (const r of sheetsFor(all, d).slice(0, SHEETS_KEPT_PER_DELETION)) needed.add(r.id);
  }
  old.splice(0, old.length, ...old.filter((r) => !needed.has(r.id)));
  if (!old.length) return;
  await backupStore().remove(old.map((r) => r.stockKey));
  await db.backupRun.updateMany({ where: { id: { in: old.map((r) => r.id) } }, data: { stockKey: null } });
}

// ─── Deletions (webhook) and the alert ───────────────────────────────────────
// The database writes are awaited (the webhook answers 500 when they fail, so
// Shopify retries) and are safe to repeat for one product: both happen in one
// transaction, and a deletion already counted in the last day isn't counted
// again. The alert check runs after, without holding the webhook up.
export async function recordDeletion(shop, numericId) {
  if (!numericId) return;
  const gid = `gid://shopify/Product/${numericId}`;
  await db.$transaction(async (tx) => {
    const seen = await tx.productDeletion.findFirst({
      where: { shop, productGid: gid, deletedAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
      select: { id: true },
    });
    if (!seen) await tx.productDeletion.create({ data: { shop, productGid: gid } });
    await tx.backupProduct.updateMany({
      where: { shop, productGid: gid, deletedAt: null },
      data: { deletedAt: new Date(), deletedVia: "webhook", restoredAt: null, restoredAs: null },
    });
  });
  checkDeletionAlert(shop).catch((err) => console.error("[store-backup] delete alert check:", short(err)));
}

async function checkDeletionAlert(shop) {
  const since = new Date(Date.now() - DELETE_ALERT.windowMinutes * 60 * 1000);
  const recentDeletes = await db.productDeletion.count({ where: { shop, deletedAt: { gte: since } } });
  const row = await db.storeBackup.findUnique({ where: { shop } });
  if (!shouldAlert({ recentDeletes, lastAlertAt: row?.lastAlertAt })) return;
  // the merchant's own Undo deletes the products a run created: no alarm
  const undoing = await db.migrationJob.count({
    where: {
      shop,
      mode: "undo",
      OR: [{ status: "running" }, { finishedAt: { gte: new Date(Date.now() - 10 * 60 * 1000) } }],
    },
  });
  if (undoing) return;

  // claim the alert so a burst of webhooks sends one email
  const cooldown = new Date(Date.now() - DELETE_ALERT.cooldownHours * 3600 * 1000);
  if (row) {
    const claimed = await db.storeBackup.updateMany({
      where: { shop, OR: [{ lastAlertAt: null }, { lastAlertAt: { lt: cooldown } }] },
      data: { lastAlertAt: new Date() },
    });
    if (claimed.count !== 1) return;
  } else {
    try {
      await db.storeBackup.create({ data: { shop, enabled: false, lastAlertAt: new Date(), nextRunAt: new Date(8.64e15) } });
    } catch {
      return; // another webhook created it first and sends the email
    }
  }
  await sendDeletionAlert(shop, recentDeletes, row?.alertEmail).catch((err) =>
    console.error("[store-backup] alert failed:", short(err)),
  );
}

const appUrl = (shop) =>
  `https://admin.shopify.com/store/${String(shop).replace(/\.myshopify\.com$/, "")}/apps/${process.env.SHOPIFY_API_KEY || "585da15efd020b39fd2f3cd76f38c4ef"}/app/backups`;

async function sendDeletionAlert(shop, count, knownEmail) {
  let to = knownEmail;
  if (!to) {
    const d = await gql(adminFor(shop), Q_SHOP).catch(() => null);
    to = d?.shop?.contactEmail || d?.shop?.email;
  }
  if (!to) return;
  const plan = await planOf(shop);
  const covered = !!backupPlan(plan);
  const held = covered ? await db.backupProduct.count({ where: { shop, deletedAt: { not: null }, restoredAt: null } }) : 0;
  const subject = `${count} products were just deleted from ${shop}`;
  const body = covered
    ? `<p><b>${count} products</b> were deleted from your store in the last ${DELETE_ALERT.windowMinutes} minutes.</p>
       <p>If that wasn't on purpose, ${APP_NAME} has them backed up (${held} deleted product(s) can be restored). Open Backups to restore them in one click, with their images, variants and prices.</p>
       <p><a href="${esc(appUrl(shop))}">Open Backups</a></p>`
    : `<p><b>${count} products</b> were deleted from your store in the last ${DELETE_ALERT.windowMinutes} minutes.</p>
       <p>If that wasn't on purpose: ${APP_NAME} can keep a daily backup of every product and bring deleted ones back in one click. Backups are part of every paid plan.</p>
       <p><a href="${esc(appUrl(shop))}">See Backups</a></p>`;
  await sendEmail({ type: "alert", shop, to, subject, html: body, text: body.replace(/<[^>]+>/g, "") });
}

// ─── Plan changes, purge ─────────────────────────────────────────────────────
async function sendPurgeWarning(shop, to, when) {
  if (!to) return;
  const date = when.toISOString().slice(0, 10);
  const html = `<p>Your store is no longer on a paid ${APP_NAME} plan, so product backups have stopped.</p>
    <p>Your saved backups will be <b>deleted on ${date}</b>. Choose any paid plan before then to keep them.</p>
    <p><a href="${esc(appUrl(shop))}">Open Backups</a></p>`;
  await sendEmail({ type: "alert", shop, to, subject: `Your product backups will be deleted on ${date}`, html, text: html.replace(/<[^>]+>/g, "") });
}

export async function deleteAllBackups(shop) {
  const store = backupStore();
  if (store) {
    const keys = await store.list(shopPrefix(shop));
    if (keys.length) await store.remove(keys);
  }
  await db.$transaction([
    db.productVersion.deleteMany({ where: { shop } }),
    db.backupProduct.deleteMany({ where: { shop } }),
    db.backupImage.deleteMany({ where: { shop } }),
    db.backupRun.deleteMany({ where: { shop } }),
    db.backupRestore.deleteMany({ where: { shop } }),
    db.productDeletion.deleteMany({ where: { shop } }),
    db.storeBackup.deleteMany({ where: { shop } }),
  ]);
}

// Paid stores get a row (first backup soon); rows whose store dropped to Free
// get a purge date and a warning; re-subscribed stores lose theirs; due purges run.
let lastPlanPass = 0;
export async function reconcilePlans(now = new Date()) {
  if (now.getTime() - lastPlanPass < 10 * 60 * 1000) return [];
  lastPlanPass = now.getTime();
  const out = [];
  // effectivePlan needs pendingPlan/lockedUntil too: without them a cancel to
  // Free whose paid period ended still looks paid, and its backups are never
  // warned about or purged
  const subs = await db.subscription.findMany({ select: { shop: true, plan: true, status: true, pendingPlan: true, lockedUntil: true } });
  const rows = new Map((await db.storeBackup.findMany()).map((r) => [r.shop, r]));
  const planByShop = new Map(subs.map((s) => [s.shop, effectivePlan(s, s.shop)]));
  for (const [shop, plan] of planByShop) {
    if (backupPlan(plan) && !rows.has(shop)) {
      const installed = await db.session.count({ where: { shop } });
      if (!installed) continue;
      await db.storeBackup.create({ data: { shop, nextRunAt: new Date(now.getTime() + 60 * 1000) } }).catch(() => {});
      out.push(`${shop}: backups on`);
    }
  }
  for (const row of rows.values()) {
    const plan = planByShop.get(row.shop) || effectivePlan(null, row.shop);
    const holds = row.lastOkAt || (await db.backupProduct.count({ where: { shop: row.shop } })) > 0;
    if (backupPlan(plan)) {
      const data = {};
      if (row.purgeAfter) Object.assign(data, { purgeAfter: null, purgeWarnedAt: null });
      if (!row.enabled) Object.assign(data, { enabled: true, nextRunAt: new Date(now.getTime() + 60 * 1000) });
      if (Object.keys(data).length) {
        await db.storeBackup.update({ where: { shop: row.shop }, data });
        out.push(`${row.shop}: backups on again`);
      }
      continue;
    }
    if (!holds) continue;
    if (row.purgeAfter && row.purgeAfter <= now) {
      await deleteAllBackups(row.shop);
      out.push(`${row.shop}: backups deleted (plan ended ${PURGE_GRACE_DAYS}+ days ago)`);
      continue;
    }
    const { purgeAfter } = purgeAfterFor(plan, row.purgeAfter, now);
    if (purgeAfter !== undefined && purgeAfter !== null) {
      await db.storeBackup.update({ where: { shop: row.shop }, data: { purgeAfter, enabled: false } });
      // claimed first: both machines run this, and the warning goes out once
      const claimed = await db.storeBackup.updateMany({ where: { shop: row.shop, purgeWarnedAt: null }, data: { purgeWarnedAt: now } });
      if (claimed.count === 1) await sendPurgeWarning(row.shop, row.alertEmail, purgeAfter).catch(() => {});
      out.push(`${row.shop}: backups stop, delete on ${purgeAfter.toISOString().slice(0, 10)}`);
    }
  }
  await db.productDeletion.deleteMany({ where: { deletedAt: { lt: new Date(now.getTime() - 24 * 3600 * 1000) } } });
  return out;
}

// A store whose scheduled backups keep failing would only notice when it needs
// one. Mailed once no backup has worked for ALERT_AFTER (a daily backup that
// failed twice), and every three days while that lasts.
const FAIL_ALERT_AFTER_MS = 40 * 3600 * 1000;
const FAIL_ALERT_EVERY_MS = 72 * 3600 * 1000;
export async function alertFailingBackups(now = new Date()) {
  const silentSince = new Date(now.getTime() - FAIL_ALERT_AFTER_MS);
  const quiet = { OR: [{ lastFailAlertAt: null }, { lastFailAlertAt: { lt: new Date(now.getTime() - FAIL_ALERT_EVERY_MS) } }] };
  const rows = await db.storeBackup.findMany({
    where: {
      enabled: true, purgeAfter: null, lastStatus: "failed",
      AND: [quiet, { OR: [{ lastOkAt: { lte: silentSince } }, { lastOkAt: null, createdAt: { lte: silentSince } }] }],
    },
    orderBy: { shop: "asc" },
    take: 50,
  });
  const out = [];
  for (const row of rows) {
    const plan = backupPlan(await planOf(row.shop));
    const contact = row.alertEmail ? null : await db.merchantContact.findUnique({ where: { shop: row.shop } });
    const to = row.alertEmail || (contact?.uninstalledAt ? null : contact?.email);
    // Claimed first: both machines run this, one sends. One nobody can be told
    // about is claimed too: looked at again in three days, it doesn't keep the
    // stores after it out of this batch.
    const claimed = await db.storeBackup.updateMany({ where: { shop: row.shop, ...quiet }, data: { lastFailAlertAt: now } });
    if (claimed.count !== 1 || !to || !plan) continue;
    const last = row.lastOkAt ? `The last one that worked is from ${new Date(row.lastOkAt).toISOString().slice(0, 10)}.` : "None has worked yet.";
    const html = `<p>The automatic product backup of <b>${esc(row.shop)}</b> has not been working. ${last}</p>
    <p>Reason: ${esc(row.lastError || "no further detail was recorded")}</p>
    <p>Older backups are safe and it keeps trying. To try now, open Backups and press Back up now; if it fails again, reply to this email and we will look into it.</p>
    <p><a href="${esc(appUrl(row.shop))}">Open Backups</a></p>`;
    await sendEmail({
      type: "alert", shop: row.shop, to, replyTo: "contact@zilancer.com",
      subject: `Product backups are not working for ${row.shop}`, html, text: html.replace(/<[^>]+>/g, ""),
    });
    out.push(`${row.shop}: backups failing, owner told`);
  }
  return out;
}

// ─── Scheduler ───────────────────────────────────────────────────────────────
const g = global;
export async function runDueBackups(now = new Date()) {
  if (!backupStore()) return [];
  const notes = await reconcilePlans(now).catch((err) => [`plans: ${short(err)}`]);
  notes.push(...(await alertFailingBackups(now).catch((err) => [`failure alerts: ${short(err)}`])));
  // a backup whose machine stopped is closed here, and made again soon
  await failStaleRuns(null).catch((err) => notes.push(`stopped backups: ${short(err)}`));
  // a restore whose machine stopped is taken over here
  await resumeRestores().catch((err) => notes.push(`resume: ${short(err)}`));
  if (g.zsBackupBusy) return notes;
  const due = await db.storeBackup.findMany({
    where: { enabled: true, purgeAfter: null, nextRunAt: { lte: now } },
    orderBy: { nextRunAt: "asc" },
    take: 5,
  });
  for (const row of due) {
    const plan = await planOf(row.shop);
    const next = nextBackupAt(plan, row.shop, now) || new Date(now.getTime() + 24 * 3600 * 1000);
    const claimed = await db.storeBackup.updateMany({
      where: { shop: row.shop, enabled: true, nextRunAt: { lte: now } },
      data: { nextRunAt: next },
    });
    if (claimed.count !== 1) continue;
    g.zsBackupBusy = true;
    const trigger = row.manualRunAt && now - row.manualRunAt < 10 * 60 * 1000 ? "manual" : "schedule";
    // runs in the background; the ticker keeps ticking
    runBackup(row.shop, { trigger })
      .then((r) => console.log("[store-backup]", row.shop, r.status, r.summary))
      .catch((err) => console.error("[store-backup]", row.shop, short(err)))
      .finally(() => {
        g.zsBackupBusy = false;
      });
    notes.push(`${row.shop}: backup started`);
    break; // one store at a time per machine
  }
  return notes;
}

// "Back up now": → { ok, error? }
export async function requestManualBackup(shop) {
  const row = await db.storeBackup.findUnique({ where: { shop } });
  if (!row || !row.enabled) return { ok: false, error: "Backups are not on for this store." };
  if (row.manualRunAt && Date.now() - row.manualRunAt.getTime() < MANUAL_BACKUP_COOLDOWN_MS) {
    return { ok: false, error: "A backup was started a few minutes ago. Please wait a little before starting another." };
  }
  await failStaleRuns(shop);
  const running = await db.backupRun.count({ where: { shop, status: "running" } });
  if (running) return { ok: false, error: "A backup is running right now." };
  await db.storeBackup.update({ where: { shop }, data: { nextRunAt: new Date(), manualRunAt: new Date() } });
  return { ok: true };
}

// Turn backups on for a store that just picked a paid plan (no wait for the pass).
export async function ensureBackupRow(shop) {
  const plan = await planOf(shop);
  if (!backupPlan(plan)) return null;
  return db.storeBackup.upsert({
    where: { shop },
    update: {},
    create: { shop, nextRunAt: new Date(Date.now() + 60 * 1000) },
  });
}

// ─── Reading backups (UI) ────────────────────────────────────────────────────
export async function backupOverview(shop) {
  const plan = await planOf(shop);
  // a run whose machine stopped would otherwise show "Running" (and keep
  // "Back up now" disabled) until the next backup
  await failStaleRuns(shop).catch(() => {});
  const row = await db.storeBackup.findUnique({ where: { shop } });
  const [held, deleted, versions, lastRuns, restores, bytes] = await Promise.all([
    db.backupProduct.count({ where: { shop, deletedAt: null } }),
    db.backupProduct.count({ where: { shop, deletedAt: { not: null }, restoredAt: null } }),
    db.productVersion.count({ where: { shop } }),
    db.backupRun.findMany({ where: { shop }, orderBy: { startedAt: "desc" }, take: 8 }),
    db.backupRestore.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 5 }),
    db.backupRun.aggregate({ where: { shop }, _sum: { bytesStored: true } }),
  ]);
  return {
    plan,
    rules: backupPlan(plan),
    configured: !!backupStore(),
    row,
    held,
    deleted,
    versions,
    // BigInt column (a run can store more than 2 GB): plain numbers for the UI
    bytes: Number(bytes._sum.bytesStored || 0),
    runs: lastRuns.map((r) => ({ ...r, bytesStored: Number(r.bytesStored || 0) })),
    restores,
  };
}

export async function listProducts(shop, { q = "", deleted = false, take = 50, skip = 0 } = {}) {
  const term = q.trim();
  const where = {
    shop,
    ...(deleted ? { deletedAt: { not: null }, restoredAt: null } : {}),
    ...(term
      ? { OR: [{ title: { contains: term, mode: "insensitive" } }, { handle: { contains: term, mode: "insensitive" } }, { skus: { contains: term, mode: "insensitive" } }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    db.backupProduct.findMany({ where, orderBy: deleted ? { deletedAt: "desc" } : { title: "asc" }, take, skip }),
    db.backupProduct.count({ where }),
  ]);
  return { rows, total };
}

// Versions of one product, newest first, each with what changed from the one before.
export async function productHistory(shop, productGid, { limit = 30 } = {}) {
  const product = await db.backupProduct.findUnique({ where: { shop_productGid: { shop, productGid } } });
  if (!product) return null;
  const versions = await db.productVersion.findMany({
    where: { shop, productGid },
    orderBy: { capturedAt: "desc" },
    take: limit + 1,
  });
  const store = backupStore();
  // a copy missing from storage (or unreadable) shows as an empty row instead
  // of crashing the page
  const readSnap = async (key) => {
    if (!store) return null;
    try {
      const buf = await store.get(key);
      return buf ? unpackJson(buf) : null;
    } catch {
      return null;
    }
  };
  const snaps = await Promise.all(versions.map((v) => readSnap(v.r2Key)));
  const list = versions.slice(0, limit).map((v, i) => ({
    id: v.id,
    capturedAt: v.capturedAt,
    bytes: v.bytes,
    title: snaps[i]?.title,
    price: snaps[i]?.variants?.[0]?.price,
    variants: snaps[i]?.variants?.length || 0,
    images: (snaps[i]?.media || []).filter((m) => m.type === "IMAGE").length,
    missing: !snaps[i],
    changes: snaps[i] ? changedFields(snaps[i + 1] || null, snaps[i]) : [],
  }));
  return { product, versions: list, more: versions.length > limit };
}

// What restoring this version would change on the live product.
export async function restorePreview(shop, versionId) {
  const v = await db.productVersion.findFirst({ where: { id: versionId, shop } });
  if (!v) return { error: "Version not found." };
  const buf = backupStore() ? await backupStore().get(v.r2Key).catch(() => null) : null;
  if (!buf) return { error: "This saved copy could not be read. Try another version." };
  let snap;
  try {
    snap = unpackJson(buf);
  } catch {
    return { error: "This saved copy could not be read. Try another version." };
  }
  let live;
  try {
    live = await liveSnapshot(adminFor(shop), v.productGid);
  } catch (err) {
    // not "deleted": the product may well exist, Shopify just didn't answer
    console.error("[store-backup] preview live read:", short(err));
    return { error: "Couldn't read the product from Shopify just now. Please try again in a minute." };
  }
  if (!live) return { gone: true, rows: [], snap: { title: snap.title, handle: snap.handle } };
  // A restore switches the version's sales channels on. It switches none off:
  // one on now may not have existed when the version was saved.
  const pubs = [...new Set([...live.snap.publications, ...(snap.publications || [])])].sort();
  return { gone: false, rows: diffSnapshots(live.snap, { ...snap, publications: pubs }), snap: { title: snap.title, handle: snap.handle } };
}

// ─── Restore ─────────────────────────────────────────────────────────────────
// items: [{ productGid, versionId? }] — no versionId = the newest version
export async function startRestore(shop, items, { onHandleTaken = "skip", restoreStock = true } = {}) {
  if (!backupStore()) return { error: "Backup storage is not configured." };
  if (!backupPlan(await planOf(shop))) return { error: "Restoring needs a paid plan." };
  const clean = (items || []).filter((i) => i?.productGid).slice(0, 10000);
  if (!clean.length) return { error: "Nothing selected." };
  const busy = { error: "A restore is already running. Wait for it to finish." };
  const running = await db.backupRestore.count({ where: { shop, status: "running" } });
  if (running) return busy;
  let job;
  try {
    job = await db.backupRestore.create({
      data: {
        shop,
        itemsJson: JSON.stringify(clean),
        onHandleTaken: onHandleTaken === "overwrite" ? "overwrite" : "skip",
        restoreStock: !!restoreStock,
        total: clean.length,
        heartbeatAt: new Date(),
      },
    });
  } catch (err) {
    if (err?.code === "P2002") return busy; // a double click: the other request won
    throw err;
  }
  runRestore(job.id, { claimed: true }).catch((err) => console.error("[store-backup] restore", job.id, short(err)));
  return { id: job.id };
}

export async function cancelRestore(shop, id) {
  await db.backupRestore.updateMany({ where: { id, shop, status: "running" }, data: { cancelRequested: true } });
}

async function pagedIds(admin, query, root) {
  const ids = new Set();
  let cursor = null;
  for (let page = 0; page < 200; page++) {
    const d = await gql(admin, query, { cursor });
    const conn = d?.[root];
    for (const n of conn?.nodes || []) if (n.isActive !== false) ids.add(n.id);
    if (!conn?.pageInfo?.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return ids;
}

// What was just put back is what the product has now, so it goes on top of the
// history. Otherwise the state saved right before the restore stays the newest
// one, and a product deleted before the next backup would come back as that.
async function markNewest(shop, productGid, version) {
  const top = await db.productVersion.findFirst({ where: { shop, productGid }, orderBy: { capturedAt: "desc" }, select: { hash: true, capturedAt: true } });
  if (!top || top.hash === version.hash) return;
  const { hash, r2Key, bytes } = version;
  const now = new Date(Math.max(Date.now(), new Date(top.capturedAt).getTime() + 1));
  await db.productVersion.create({ data: { shop, productGid, hash, r2Key, bytes, capturedAt: now } });
  await db.backupProduct.updateMany({ where: { shop, productGid }, data: { latestHash: hash, lastChangedAt: now, versionCount: { increment: 1 } } });
}

// making: this item was being created again when the server running the restore
// stopped (see noteMaking): { handle, at, free }
async function restoreOne(admin, shop, item, ctx, making = null) {
  const store = backupStore();
  const bp = await db.backupProduct.findUnique({ where: { shop_productGid: { shop, productGid: item.productGid } } });
  if (!bp && making) {
    // it got as far as moving the history to the new product
    const moved = await db.backupProduct.findFirst({
      where: { shop, handle: making.handle, restoredAs: { not: null }, restoredAt: { gte: new Date(making.at) } },
    });
    if (moved) return { status: "restored", newId: moved.productGid, title: moved.title, note: "" };
  }
  if (!bp) return { status: "failed", error: "not in the backup" };
  const version = item.versionId
    ? await db.productVersion.findFirst({ where: { id: item.versionId, shop, productGid: item.productGid } })
    : // the newest from before this restore: the one below saves the live state
      await db.productVersion.findFirst({
        where: { shop, productGid: item.productGid, ...(ctx.startedAt ? { capturedAt: { lte: ctx.startedAt } } : {}) },
        orderBy: { capturedAt: "desc" },
      });
  if (!version) return { status: "failed", error: "no saved version" };
  const buf = await store.get(version.r2Key);
  if (!buf) return { status: "failed", error: "saved copy is missing from storage" };
  const snap = unpackJson(buf);

  let existing = null;
  let targetId = null;
  // No .catch here: an error reading the live product fails this item (the
  // run's log shows it) instead of being taken as "deleted" and re-creating a
  // product that still exists. A moved history (not a product id) is gone.
  const live = await liveSnapshot(admin, item.productGid);
  // In place, saved variants whose ids aren't live are matched to live ones by
  // options/SKU (matchLiveVariants). Overwriting ANOTHER product matches by id
  // only, so that product's variants are replaced, not taken over.
  const idsOf = (x, inPlace = false) =>
    x ? { variantIds: x.variantIds, mediaIds: x.mediaIds, snap: x.snap, ...(inPlace ? { variants: x.variants } : {}) } : null;
  let overwritten = live;
  let byHand = false;
  if (live) {
    existing = idsOf(live, true);
    targetId = item.productGid;
  } else {
    const h = await gql(admin, Q_BY_HANDLE, { handle: snap.handle });
    const found = h?.productByIdentifier;
    const other = found?.id;
    // Nobody had this URL when the stopped restore began to create the product,
    // and the one that has it now is newer and has the same name: it is that
    // product. It is finished, not skipped, and its stock is left alone. One
    // that isn't what the restore would have made may be the merchant's own,
    // made by hand meanwhile: what it has is kept as a version first.
    const ours =
      other && making?.free && making.handle === snap.handle && found.title === snap.title &&
      new Date(found.createdAt || 0).getTime() >= new Date(making.at).getTime() - 2 * 60 * 1000;
    if (ours) {
      const made = await liveSnapshot(admin, other);
      existing = idsOf(made, true);
      targetId = other;
      byHand = !!made && diffSnapshots(made.snap, snap).some((r) => !/^(Images|Collections|Sales channels)$/.test(r.field));
      if (byHand) overwritten = made;
    } else if (other) {
      if (ctx.onHandleTaken !== "overwrite") {
        return { status: "skipped", error: `another product already uses the handle "${snap.handle}"` };
      }
      overwritten = await liveSnapshot(admin, other);
      existing = idsOf(overwritten);
      targetId = other;
    }
  }
  let keptNote = "";
  if (overwritten) {
    try {
      keptNote = await keepLiveVersion(shop, overwritten.snap);
    } catch (err) {
      return { status: "failed", error: `what the product has now couldn't be saved first (${short(err)}). Nothing was changed; try again` };
    }
  }

  // Signed R2 links for the images Shopify has to fetch again. A version saved
  // while an image copy failed has no media[].key, and its hash (which leaves
  // the key out) never changes, so the version is never rewritten — but a
  // later run may have copied the image: find that copy by the same source key
  // the backup uses, rather than sending Shopify's CDN URL (gone once the
  // product was deleted).
  const urls = new Map();
  const needed = (snap.media || []).filter((m) => m.type === "IMAGE" && m.src && !existing?.mediaIds?.has(m.id));
  const unkeyed = needed.filter((m) => !m.key).map((m) => srcKeyOf(m.src));
  const copies = unkeyed.length
    ? new Map(
        (await db.backupImage.findMany({ where: { shop, srcKey: { in: [...new Set(unkeyed)] } }, select: { srcKey: true, r2Key: true } })).map(
          (r) => [r.srcKey, r.r2Key],
        ),
      )
    : new Map();
  for (const m of needed) {
    const key = m.key || copies.get(srcKeyOf(m.src));
    if (key) urls.set(m.id, await store.signedUrl(key));
  }
  // Variants created again (the product is gone, another product's URL is
  // overwritten, or a saved variant matches no live one) get the saved stock.
  // Variants that already exist keep their live stock (productSetInput sets
  // new ones only). Products that don't track stock have none to save: no
  // sheet lookup for them (sheets hold tracked items only, so it would load
  // every sheet looking for it).
  const matched = matchLiveVariants(snap.variants, existing);
  const needsStock = (snap.variants || []).some((v) => v.inventoryItem?.tracked && !matched.has(v.id));
  const stock = ctx.restoreStock && needsStock ? await ctx.stockFor(bp, item.productGid, snap) : null;

  if (!live) await ctx.noteMaking?.({ handle: snap.handle, free: !targetId || !!(making?.free && targetId && (!overwritten || byHand)), at: making?.at || new Date().toISOString() });

  let lastErr = "";
  let skip = {};
  let hiccups = 0;
  for (let round = 0; round < 12; round++) {
    const { input: full, notes, stock: stockCount } = productSetInput(snap, {
      imageUrl: (m) => urls.get(m.id) || null,
      existing,
      collections: ctx.collections,
      locations: ctx.locations,
      stock,
      skip,
    });
    const input = withoutFields(full, skip);
    let refused = null;
    let d;
    try {
      d = await gql(admin, M_PRODUCT_SET, { input, identifier: targetId ? { id: targetId } : null });
    } catch (err) {
      lastErr = short(err);
      // The failed call may still have run. When it was creating the product,
      // look for it by handle (nothing had it before) and update that one
      // instead of creating a second copy; if that lookup fails too, stop.
      // When it was updating, refresh the variant/media ids it may have changed.
      try {
        if (!targetId) {
          const h = await gql(admin, Q_BY_HANDLE, { handle: snap.handle });
          const made = h?.productByIdentifier?.id;
          if (made) {
            targetId = made;
            existing = idsOf(await liveSnapshot(admin, made));
          }
        } else {
          const now = await liveSnapshot(admin, targetId);
          if (now) existing = idsOf(now, targetId === item.productGid);
        }
      } catch (checkErr) {
        return { status: "failed", error: `${lastErr} (then: ${short(checkErr)})` };
      }
      // No answer, or Shopify busy: says nothing about what was sent, so the
      // same is sent again. An error about the request itself (a product too
      // big for one call, say) is a refusal: less is sent.
      if (classifyGqlError(err) !== "fatal") {
        if (++hiccups >= 3) break;
        await sleep(3000 * hiccups);
        continue;
      }
      if (/access denied|access scope/i.test(lastErr)) break;
      refused = [{ message: lastErr }];
    }
    const ue = refused || d?.productSet?.userErrors || [];
    const newId = d?.productSet?.product?.id;
    if (!ue.length && newId) {
      // what it is now comes from the backup: no noted pair may overwrite it
      await forgetPairsOf(db, shop, [item.productGid, newId]).catch((err) => console.error("[backup] pairs not forgotten:", err?.message || err));
      const pubs = (snap.publications || []).filter((p) => ctx.publications.has(p));
      let pubNote = "";
      if (pubs.length) {
        try {
          const pd = await gql(admin, M_PUBLISH, { id: newId, input: pubs.map((publicationId) => ({ publicationId })) });
          pubNote = errs(pd?.publishablePublish?.userErrors);
        } catch (err) {
          pubNote = short(err);
        }
        if (pubNote) pubNote = `its sales channels were not all set (${pubNote})`;
      }
      if (newId !== item.productGid) {
        // Keep the history on the product as it now exists. When another
        // product (B) was overwritten, B's own history moves to a tombstone key
        // first: it stays listed as deleted ("replaced") and restorable, and
        // never mixes with this product's versions.
        const now = new Date();
        const tomb = tombstoneKey(newId, now.getTime());
        await db.$transaction([
          db.productVersion.updateMany({ where: { shop, productGid: newId }, data: { productGid: tomb } }),
          db.backupProduct.updateMany({
            where: { shop, productGid: newId },
            data: { productGid: tomb, deletedAt: now, deletedVia: "replaced", restoredAt: null, restoredAs: null },
          }),
          db.productVersion.updateMany({ where: { shop, productGid: item.productGid }, data: { productGid: newId } }),
          db.backupProduct.update({
            where: { id: bp.id },
            data: { productGid: newId, title: snap.title, handle: snap.handle, deletedAt: null, deletedVia: null, restoredAt: now, restoredAs: newId },
          }),
        ]);
      } else {
        await db.backupProduct.update({
          where: { id: bp.id },
          data: { title: snap.title, handle: snap.handle, deletedAt: null, deletedVia: null, restoredAt: new Date() },
        });
      }
      await markNewest(shop, newId, version).catch((err) => console.error("[backup] restored version not noted as newest:", err?.message || err));
      const stockNote =
        ctx.restoreStock && stockCount.wanted && !stockCount.found ? "no stock levels saved for this product, stock left at 0" : "";
      const lost = [fallbackNote(skip), pubNote].filter(Boolean);
      const note = [...lost, ...notes, stockNote, keptNote].filter(Boolean).join("; ");
      return { status: "restored", note, newId, title: snap.title, partial: lost.length > 0 };
    }
    lastErr = errs(ue) || "Shopify returned no product";
    skip = ue.length ? leaveOut(input, ue, skip) : null;
    if (!skip) break;
  }
  return { status: "failed", error: lastErr };
}

// A restore belongs to the machine that last touched heartbeatAt. Another
// machine takes it over only once that is RESTORE_STALE_MS old, so a restart or
// deploy never runs the same restore twice (which would create duplicates).
const RESTORE_STALE_MS = 10 * 60 * 1000;
const quietRestore = () => [
  { heartbeatAt: null },
  { heartbeatAt: { lt: new Date(Date.now() - RESTORE_STALE_MS) } },
  // begun before this server started: a few missed heartbeats are enough
  { createdAt: { lt: BOOTED_AT }, heartbeatAt: { lt: new Date(Math.min(BOOTED_AT.getTime(), Date.now() - ORPHAN_MS)) } },
];
const RESTORE_HEARTBEAT_MS = 60 * 1000;
async function claimRestore(id) {
  const r = await db.backupRestore.updateMany({
    where: {
      id,
      status: "running",
      OR: quietRestore(),
    },
    data: { heartbeatAt: new Date() },
  });
  return r.count === 1;
}

export async function runRestore(id, { claimed = false } = {}) {
  if (!claimed && !(await claimRestore(id))) return;
  // one product can take longer than RESTORE_STALE_MS: everything it has now is
  // saved first, images included
  const beat = setInterval(() => {
    db.backupRestore.updateMany({ where: { id, status: "running" }, data: { heartbeatAt: new Date() } }).catch(() => {});
  }, RESTORE_HEARTBEAT_MS);
  beat.unref?.();
  try {
    await runClaimedRestore(id);
  } finally {
    clearInterval(beat);
  }
}

async function runClaimedRestore(id) {
  const job = await db.backupRestore.findUnique({ where: { id } });
  if (!job || job.status !== "running") return;
  const shop = job.shop;
  const items = JSON.parse(job.itemsJson);
  // a restore taken over after a restart keeps the log of the items already done
  const log = (() => {
    try {
      return JSON.parse(job.logJson || "[]");
    } catch {
      return [];
    }
  })();
  // Written before a product is created again. If the server stops between that
  // and the note that it was done, the next one finds its own product by this
  // line instead of skipping it as somebody else's.
  let making = log.find((l) => l.making)?.making || null;
  const dropMaking = () => {
    const i = log.findIndex((l) => l.making);
    if (i >= 0) log.splice(i, 1);
    making = null;
  };
  const noteMaking = async (m) => {
    dropMaking();
    log.push({ t: m.handle, s: "running", m: "", making: m });
    await db.backupRestore.update({ where: { id }, data: { logJson: JSON.stringify(log.slice(-500)) } });
  };
  const finish = (status, counts) =>
    db.backupRestore.update({
      where: { id },
      data: { ...counts, status, finishedAt: new Date(), logJson: JSON.stringify(log.slice(-500)) },
    });
  let admin;
  let ctx;
  try {
    admin = adminFor(shop);
    ctx = await restoreContext(admin, shop, job);
  } catch (err) {
    // Setup failed (token revoked, store uninstalled, Shopify down). Left as
    // "running", resumeRestores tries again once the heartbeat is stale; after
    // RESTORE_SETUP_TRIES failures in a row, or when Stop was pressed, it ends
    // here so it never blocks new restores for good.
    log.push({ t: "", s: "failed", m: `couldn't start (${short(err)})`, setup: true });
    let tries = 0;
    for (let k = log.length - 1; k >= 0 && log[k]?.setup; k--) tries++;
    const fresh = await db.backupRestore.findUnique({ where: { id }, select: { cancelRequested: true } }).catch(() => null);
    const counts = { done: job.done, restored: job.restored, failed: job.failed, skipped: job.skipped };
    if (fresh?.cancelRequested) await finish("stopped", counts);
    else if (tries >= RESTORE_SETUP_TRIES) await finish(job.restored ? "partial" : "failed", counts);
    else await db.backupRestore.update({ where: { id }, data: { logJson: JSON.stringify(log.slice(-500)) } });
    return;
  }
  const counts = { done: job.done, restored: job.restored, failed: job.failed, skipped: job.skipped };
  // something of a product was left out; kept in the log for a takeover
  let incomplete = log.some((l) => l.part);
  for (let i = job.done; i < items.length; i++) {
    // before every item: Stop takes effect at once (and right after a takeover)
    const fresh = await db.backupRestore.findUnique({ where: { id }, select: { cancelRequested: true } });
    // (a product the stopped server was creating is finished first)
    if (fresh?.cancelRequested && !making) {
      await finish("stopped", counts);
      return;
    }
    await db.backupRestore.update({ where: { id }, data: { heartbeatAt: new Date() } }).catch(() => {});
    let r;
    for (let attempt = 1; !r; attempt++) {
      try {
        r = await restoreOne(admin, shop, items[i], { ...ctx, noteMaking }, making);
      } catch (err) {
        // it may have been created already: once more, and it is found again
        if (making && attempt === 1) await sleep(3000);
        else r = { status: "failed", error: short(err) };
      }
    }
    dropMaking();
    counts.done++;
    if (r.status === "restored") counts.restored++;
    else if (r.status === "skipped") counts.skipped++;
    else counts.failed++;
    const bp = await db.backupProduct.findFirst({
      where: { shop, productGid: { in: [items[i].productGid, r.newId].filter(Boolean) } },
      select: { title: true },
    });
    if (r.partial) incomplete = true;
    log.push({ t: r.title || bp?.title || items[i].productGid, s: r.status, m: r.error || r.note || "", ...(r.partial ? { part: true } : {}) });
    // After every item: a machine that takes the restore over starts at
    // `done`, so anything finished but not saved would run twice (a product
    // created twice, or failing as "not in the backup" once it moved).
    await db.backupRestore.update({ where: { id }, data: { ...counts, logJson: JSON.stringify(log.slice(-500)) } });
  }
  const status = counts.failed && !counts.restored ? "failed" : counts.failed || incomplete ? "partial" : "completed";
  await finish(status, counts);
}

const RESTORE_SETUP_TRIES = 3;
const SHEET_CACHE_MAX = 2;

async function restoreContext(admin, shop, job) {
  let sheets;
  const sheetCache = new Map();
  return {
    onHandleTaken: job.onHandleTaken,
    startedAt: job.createdAt,
    restoreStock: job.restoreStock,
    collections: await pagedIds(admin, Q_CUSTOM_COLLECTIONS, "collections"),
    locations: await pagedIds(admin, Q_LOCATIONS, "locations"),
    publications: new Set(((await gql(admin, Q_SHOP))?.publications?.nodes || []).map((n) => n.id)),
    // The newest stock sheet taken while the product still existed: a sheet
    // from after the deletion has no entry for it.
    // Stock of the saved version's variants from the newest sheet taken before
    // the deletion. Sheets are keyed by the product ID of their day, and a
    // product restored once has a new ID, so the variant IDs in the saved
    // version (the ones the sheet knows) are matched too.
    stockFor: async (bp, productGid, snap) => {
      if (!sheets) {
        sheets = await db.backupRun.findMany({
          where: { shop, stockKey: { not: null } },
          orderBy: { startedAt: "desc" },
          select: { id: true, startedAt: true, stockKey: true },
        });
      }
      // strictly before a deletion (see sheetsFor; pruning keeps the same ones)
      const wanted = (snap.variants || []).map((v) => v.id).filter(Boolean);
      for (const run of sheetsFor(sheets, bp).slice(0, 12)) {
        if (!sheetCache.has(run.id)) {
          // a sheet is the whole store's stock: keep only the last few in memory
          while (sheetCache.size >= SHEET_CACHE_MAX) sheetCache.delete(sheetCache.keys().next().value);
          const buf = await backupStore().get(run.stockKey).catch(() => null);
          const sheet = buf ? unpackJson(buf) : null;
          const byVariant = new Map();
          for (const per of Object.values(sheet || {})) for (const [vid, q] of Object.entries(per || {})) byVariant.set(vid, q);
          sheetCache.set(run.id, { sheet, byVariant });
        }
        // Only the saved version's variant ids count: the sheet's entry for the
        // product's current id holds its CURRENT variants, which a version from
        // before a re-creation doesn't have (variant ids are unique store-wide).
        const { byVariant } = sheetCache.get(run.id);
        const found = {};
        for (const vid of wanted) if (byVariant.has(vid)) found[vid] = byVariant.get(vid);
        if (Object.keys(found).length) return found;
      }
      return null;
    },
  };
}

// After a restart, a restore that was running picks up where it stopped.
// Safe to call on every tick: runRestore only takes a restore whose heartbeat
// has gone quiet (its machine stopped).
export async function resumeRestores() {
  const open = await db.backupRestore.findMany({
    where: { status: "running", OR: quietRestore() },
    select: { id: true },
  });
  for (const r of open) runRestore(r.id).catch((err) => console.error("[store-backup] resume", r.id, short(err)));
}

export const __test = { urlPath, effectivePlan };
