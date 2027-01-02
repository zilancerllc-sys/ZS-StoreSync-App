// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — live stock sync (one way: source → this store)
//
//  inventory_levels/update from a source store queues the inventory item for
//  every store that switched live stock on for that source. The ticker drains
//  the queue about every minute: it reads the CURRENT stock from the source
//  (never trusting the webhook body), finds the same variant on this store by
//  SKU then barcode, and writes only what changed. Every guard lives in
//  lib/inventory-guards.js.
// ═════════════════════════════════════════════════════════════════════════════
import { randomUUID } from "node:crypto";
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import { gql, sleep, variantSignature } from "./migrator.server";
import { getUsage } from "./credits.server";
import { getVerifiedConnection } from "./connection.server";
import { planHas } from "./lib/plan-features.js";
import { notifyLiveStockPaused, notifyLiveStockProblem } from "./notify.server";
import {
  pickTargetVariant,
  planInventoryWrites,
  dropsToZero,
  tooManyZeros,
  normalizeGuards,
  cleanLocationMap,
  requeueRows,
  MAX_TRIES,
} from "./lib/inventory-guards.js";
import { classifyGqlError } from "./lib/gql-errors.js";
import { instantSyncCycle } from "./lib/instant-sync-graph.js";

const SETTLE_MS = 20 * 1000;
const ITEMS_PER_TICK = 100; // per pair, per minute — the rate limit
const READ_BATCH = 10;
const ACTIVITY_MAX = 50;
// A claimed row older than this belongs to a server that stopped mid-batch.
const CLAIM_STALE_MS = 15 * 60 * 1000;
// Write calls one tick may use to find the items Shopify refuses.
const MAX_SET_CALLS = 40;
// A source store that can't be reached for this long is mailed about, once.
const SOURCE_DOWN_MAIL_MS = 60 * 60 * 1000;

// ── Which stores are live sources? Cached, because every store with the app
// sends inventory webhooks and almost none of them are sources.
// forgetLiveSourceCache only clears the machine that saved; the other machine
// would drop a newly switched-on store's webhooks for up to a minute. So a
// store missing from the set is re-checked once the set is a few seconds old
// (a hit can stay cached: a stale hit only queues rows the drain then drops).
const SOURCE_CACHE_MS = 60 * 1000;
const SOURCE_MISS_RECHECK_MS = 5 * 1000;
let sourceCache = { at: 0, set: new Set() };
async function isLiveSource(sourceShop) {
  const age = Date.now() - sourceCache.at;
  const hit = sourceCache.set.has(sourceShop);
  if (age < (hit ? SOURCE_CACHE_MS : SOURCE_MISS_RECHECK_MS)) return hit;
  return (await loadLiveSources()).has(sourceShop);
}
async function loadLiveSources() {
  const rows = await db.liveInventorySync.findMany({
    where: { enabled: true },
    select: { sourceShop: true },
    distinct: ["sourceShop"],
  });
  sourceCache = { at: Date.now(), set: new Set(rows.map((r) => r.sourceShop)) };
  return sourceCache.set;
}
export function forgetLiveSourceCache() {
  sourceCache = { at: 0, set: new Set() };
}

export async function queueInventoryChange(sourceShop, inventoryItemId) {
  if (!/^\d+$/.test(String(inventoryItemId))) return;
  if (!(await isLiveSource(sourceShop))) return;
  // a paused pairing keeps collecting: the changes are written after Resume
  const owners = await db.liveInventorySync.findMany({
    where: { sourceShop, enabled: true },
    select: { ownerShop: true, approvedAt: true },
  });
  if (!owners.length) return;
  // a change after the merchant's one-time approval isn't covered by it
  for (const o of owners) {
    if (!o.approvedAt) continue;
    await db.pendingInventorySync.updateMany({
      where: { ownerShop: o.ownerShop, sourceShop, inventoryItemId: String(inventoryItemId), createdAt: { lte: o.approvedAt } },
      data: { createdAt: new Date() },
    });
  }
  // a fresh change is tried at once, whatever happened to the one before it
  await db.pendingInventorySync.updateMany({
    where: {
      ownerShop: { in: owners.map((o) => o.ownerShop) },
      sourceShop,
      inventoryItemId: String(inventoryItemId),
      attempts: { gt: 0 },
    },
    data: { attempts: 0, notBefore: null },
  });
  await db.pendingInventorySync.createMany({
    data: owners.map((o) => ({
      ownerShop: o.ownerShop,
      sourceShop,
      inventoryItemId: String(inventoryItemId),
    })),
    skipDuplicates: true,
  });
}

// ── Settings ─────────────────────────────────────────────────────────────────
export async function getLiveSettings(ownerShop, sourceShop) {
  return db.liveInventorySync.findUnique({
    where: { ownerShop_sourceShop: { ownerShop, sourceShop } },
  });
}

export function parseLocationMap(json) {
  try {
    const v = JSON.parse(json || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function parseActivity(json) {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// Paged: a store past one page would otherwise have its later locations
// missing from the mapping table (and their stock never synced).
const Q_LOCATIONS = `#graphql
  query LiveLocations($cursor: String) {
    locations(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name isActive } }
    }
  }`;

export async function readLocations(admin) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const conn = (await gql(admin, Q_LOCATIONS, { cursor }))?.locations;
    for (const e of conn?.edges || []) all.push(e.node);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) break;
    await sleep(250);
  }
  return all.filter((l) => l.isActive !== false);
}

export const LIVE_PAUSED_SUMMARY = "Paused by the safety check — nothing written.";

// pg_advisory_xact_lock key held while live stock settings are saved (any
// constant no other code uses; instant sync uses 720260001).
const LIVE_STOCK_LOCK = 720260002;

export const LIVE_LOOP_ERROR =
  "Live stock sync can't be turned on: through your other stores' live stock sync, stock changes would come back to this store and be copied around forever. Turn live stock sync off on one store in that loop first.";

// Returns { error } (shown through t()) or { ok: true }.
export async function saveLiveSettings({ ownerShop, sourceShop, enabled, locationMap, guards, sourceLocations, targetLocations }) {
  if (enabled) {
    const usage = await getUsage(ownerShop);
    if (!planHas(usage.plan, "liveInventory")) {
      return { error: "Live stock sync is on the Growth and Pro plans." };
    }
  }
  const map = cleanLocationMap(locationMap, sourceLocations, targetLocations);
  if (enabled && !Object.values(map).some(Boolean)) {
    return { error: "Pick a location on this store for at least one source location." };
  }
  const g = normalizeGuards(guards);
  // Loop check and switch-on in one transaction holding one app-wide lock, so
  // two stores switching on at the same moment can't both pass the check
  // (A→B and B→A at once) and close a loop that oversells.
  const result = await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${LIVE_STOCK_LOCK})`);
    if (enabled) {
      // Each store's writes would count as a change on the other, forever.
      const reverse = await tx.liveInventorySync.findFirst({
        where: { ownerShop: sourceShop, sourceShop: ownerShop, enabled: true },
      });
      if (reverse) {
        return { error: "Live stock sync is already on in the other direction. Turn it off on that store first." };
      }
      // a longer loop through other stores (A→B→C→A) would do the same;
      // paused pairings count, they come back on when resumed
      const edges = await tx.liveInventorySync.findMany({
        where: { enabled: true },
        select: { ownerShop: true, sourceShop: true },
      });
      if (instantSyncCycle(edges, ownerShop, sourceShop)) {
        return { error: LIVE_LOOP_ERROR };
      }
    }
    return saveLiveRow(tx, { ownerShop, sourceShop, enabled, map, g });
  });
  if (result?.error) return result;
  if (!enabled) await db.pendingInventorySync.deleteMany({ where: { ownerShop, sourceShop } });
  forgetLiveSourceCache();
  return { ok: true };
}

// "These changes are right, copy them": ends a safety pause and lets what is
// queued at this moment through the safety check, one time. `zeros` is the
// number of variants going to 0 that the merchant was shown (pausedLiveChanges)
// and confirmed: when more than that would, sync pauses again. Changes that
// come in later are checked as always. → { ok: true, queued } | { error }
export async function approveLiveChanges(ownerShop, sourceShop, zeros, now = new Date()) {
  const confirmed = /^\d{1,9}$/.test(String(zeros ?? "").trim()) ? Number(zeros) : null;
  if (confirmed === null) return { error: "The waiting changes are still being counted. Reload this page and try again." };
  const usage = await getUsage(ownerShop);
  if (!planHas(usage.plan, "liveInventory")) return { error: "Live stock sync is on the Growth and Pro plans." };
  const { count } = await db.liveInventorySync.updateMany({
    where: { ownerShop, sourceShop, enabled: true, pausedAt: { not: null } },
    data: { approvedAt: now, approvedZeros: confirmed, pausedAt: null, pauseReason: null, lastSummary: null },
  });
  if (!count) return { error: "Live stock sync isn't paused." };
  return { ok: true, queued: await countQueuedLive(ownerShop, sourceShop) };
}

// How many stock changes wait for this pairing.
export async function countQueuedLive(ownerShop, sourceShop) {
  return db.pendingInventorySync.count({ where: { ownerShop, sourceShop } });
}

// For the Rules page while live stock sync is paused:
// → { waiting, zeros, counting }
//   waiting   stock changes in the queue
//   zeros     how many of them would set a variant here to 0; null while that
//             was never counted (nothing can be confirmed then)
//   counting  true: a (newer) number is on its way, ask again in some seconds
// Counting reads both stores, which takes a while for a long queue, so it runs
// behind the page, and again only when something was queued since.
const COUNT_AGAIN_MS = 2 * 60000;
const counts = new Map(); // settings id → { running, at }
export async function pausedLiveChanges(ownerShop, sourceShop, now = new Date()) {
  const waiting = await countQueuedLive(ownerShop, sourceShop);
  const row = await db.liveInventorySync.findUnique({ where: { ownerShop_sourceShop: { ownerShop, sourceShop } } });
  if (!row?.enabled || !row.pausedAt) return { waiting, zeros: null, counting: false };
  const at = row.zerosCountedAt && new Date(row.zerosCountedAt);
  const last = counts.get(row.id);
  if (!last?.running && !(last && now - last.at < COUNT_AGAIN_MS && at)) {
    const fresh = at && !(await db.pendingInventorySync.count({ where: { ownerShop, sourceShop, createdAt: { gt: at } } }));
    if (!fresh && !(last?.failed && now - last.at < 15000)) startCount(row, now);
  }
  const state = counts.get(row.id);
  return { waiting, zeros: row.queuedZeros ?? null, counting: !!state?.running || row.queuedZeros == null };
}

function startCount(row, now) {
  const state = { at: now, failed: false };
  counts.set(row.id, state);
  state.running = countZeros(row)
    .then((n) =>
      // only for the pause it was counted in
      db.liveInventorySync.updateMany({ where: { id: row.id, pausedAt: row.pausedAt }, data: { queuedZeros: n, zerosCountedAt: now } }),
    )
    .catch((err) => {
      state.failed = true;
      console.error("[live-stock] counting the waiting changes failed:", String(err?.message || err).slice(0, 200));
    })
    .finally(() => { state.running = null; });
}
// for tests
export const countingDone = () => Promise.all([...counts.values()].map((s) => s.running));

async function countZeros(settings) {
  const { ownerShop, sourceShop } = settings;
  const { admin: source } = await unauthenticated.admin(sourceShop);
  const { admin: target } = await unauthenticated.admin(ownerShop);
  const map = parseLocationMap(settings.locationMapJson);
  let zeros = 0;
  let after = "";
  for (;;) {
    const rows = await db.pendingInventorySync.findMany({
      where: { ownerShop, sourceShop, id: { gt: after } },
      orderBy: { id: "asc" },
      take: ITEMS_PER_TICK,
    });
    if (!rows.length) return zeros;
    after = rows.at(-1).id;
    const { items, answered, lastError } = await readItems(source, target, rows);
    if (!answered) throw lastError;
    for (const it of items) it.approved = true;
    zeros += planInventoryWrites(items, map, { ...settings, approvedZeros: Infinity }).writes.filter(dropsToZero).length;
  }
}

async function saveLiveRow(tx, { ownerShop, sourceShop, enabled, map, g }) {
  const existing = await tx.liveInventorySync.findUnique({
    where: { ownerShop_sourceShop: { ownerShop, sourceShop } },
    select: { pausedAt: true, lastSummary: true },
  });
  // Resuming after a safety pause: the "Paused by the safety check" summary
  // belongs to the pause, so it must not stay on screen once sync is back on.
  const staleSummary = !!existing?.pausedAt || existing?.lastSummary === LIVE_PAUSED_SUMMARY
    // Turning it back on: an old "Turned off — …" reason (uninstall, pairing
    // removed, plan) is no longer true once sync is on again.
    || (enabled && /^Turned off/.test(existing?.lastSummary || ""));
  const data = {
    enabled,
    locationMapJson: JSON.stringify(map),
    maxZeroPerBatch: g.maxZeroPerBatch,
    maxUnitChange: g.maxUnitChange,
    // saving (or resuming) clears a pause: the merchant has looked
    pausedAt: null,
    pauseReason: null,
    // Turned off by the merchant: drop the old run summary (or an earlier
    // "Turned off — …" reason) so the Rules page doesn't show it as news.
    ...(!enabled || staleSummary ? { lastSummary: null } : {}),
  };
  await tx.liveInventorySync.upsert({
    where: { ownerShop_sourceShop: { ownerShop, sourceShop } },
    update: data,
    create: { ownerShop, sourceShop, ...data },
  });
  return null;
}

// ── Reading stock ────────────────────────────────────────────────────────────
const Q_SOURCE_ITEMS = `#graphql
  query LiveSourceItems($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on InventoryItem {
        id sku tracked
        variants(first: 1) { nodes {
          barcode title displayName selectedOptions { name value } product { handle status }
        } }
        inventoryLevels(first: 20) {
          pageInfo { hasNextPage endCursor }
          edges { node {
            location { id }
            quantities(names: ["available"]) { name quantity }
          } }
        }
      }
    }
  }`;

// Variants by SKU or barcode. The search also finds similar ones, so this reads
// no stock: that is read for the exact hits only.
// who else carries it on the source store
const Q_SOURCE_VARIANTS = `#graphql
  query LiveSourceVariants($q: String!, $cursor: String) {
    productVariants(first: 250, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { id sku barcode product { status } }
    }
  }`;

const Q_TARGET_VARIANTS = `#graphql
  query LiveTargetVariants($q: String!, $cursor: String) {
    productVariants(first: 250, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { id sku barcode title selectedOptions { name value } product { handle } }
    }
  }`;

const Q_TARGET_STOCK = `#graphql
  query LiveTargetStock($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        inventoryItem {
          id tracked
          inventoryLevels(first: 20) {
            pageInfo { hasNextPage endCursor }
            nodes {
              location { id }
              quantities(names: ["available"]) { name quantity }
            }
          }
        }
      }
    }
  }`;

// The rest of one item's stock levels, past the first 20 the batch reads
// return: without it a location after the 50th looks "not stocked" — its
// source stock is left out of the sum, or the target's level reads as empty.
const Q_MORE_LEVELS = `#graphql
  query LiveMoreLevels($id: ID!, $cursor: String) {
    inventoryItem(id: $id) {
      inventoryLevels(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          location { id }
          quantities(names: ["available"]) { name quantity }
        }
      }
    }
  }`;

// Returns every level node of an inventory item, given the first page.
export async function allLevelNodes(admin, inventoryItemId, firstNodes, pageInfo) {
  const all = [...(firstNodes || [])];
  let cursor = pageInfo?.hasNextPage ? pageInfo.endCursor : null;
  for (let page = 0; cursor && page < 50; page++) {
    const conn = (await gql(admin, Q_MORE_LEVELS, { id: inventoryItemId, cursor }))?.inventoryItem?.inventoryLevels;
    // A missing page (item deleted mid-read) must not pass as a full list:
    // the caller's catch then writes nothing for this item.
    if (!conn) throw new Error("stock levels could not be read in full");
    all.push(...(conn.nodes || []));
    cursor = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  }
  if (cursor) throw new Error("stock levels could not be read in full");
  return all;
}

const M_TRACK = `#graphql
  mutation LiveTrack($id: ID!, $input: InventoryItemInput!) {
    inventoryItemUpdate(id: $id, input: $input) { inventoryItem { id } userErrors { field message } }
  }`;
const M_ACTIVATE = `#graphql
  mutation LiveActivate($inventoryItemId: ID!, $locationId: ID!, $key: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $key) {
      inventoryLevel { id }
      userErrors { field message }
    }
  }`;
const M_SET = `#graphql
  mutation LiveSet($input: InventorySetQuantitiesInput!, $key: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $key) {
      userErrors { field message }
    }
  }`;

const qv = (v) => `"${String(v).replace(/[\\"]/g, "\\$&")}"`;
const errText = (errs) => (errs || []).map((e) => e.message).join("; ").slice(0, 300);

const code = (v) => String(v ?? "").trim();

// Every variant a search finds. It also finds similar SKUs, so it is read to
// its end; a list that doesn't end is an error, never "only these".
const TOO_MANY = "too many similar variants to check";
async function findVariants(admin, query, q) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const conn = (await gql(admin, query, { q, cursor }))?.productVariants;
    if (!conn) throw new Error("variants could not be read");
    all.push(...(conn.nodes || []));
    cursor = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) return all;
  }
  throw new Error(TOO_MANY);
}

// The variants with exactly each of these SKUs (or barcodes), put into `known`
// (kept for the whole tick) as `field:value` → [variant] or an Error. Searched
// together; when that list has no end, each on its own, so one SKU with very
// many similar ones doesn't hold back its neighbours.
async function findExact(admin, query, field, values, known) {
  const keyOf = (v) => `${field}:${v}`;
  const todo = [...new Set(values.map(code).filter(Boolean))].filter((v) => !known.has(keyOf(v)));
  if (!todo.length) return;
  const search = async (list) => {
    const found = await findVariants(admin, query, list.map((v) => `${field}:${qv(v)}`).join(" OR "));
    for (const v of list) {
      known.set(keyOf(v), [...new Map(found.filter((n) => code(n[field]) === v).map((n) => [n.id, n])).values()]);
    }
  };
  try {
    return await search(todo);
  } catch (err) {
    if (err.message !== TOO_MANY || todo.length === 1) {
      for (const v of todo) known.set(keyOf(v), err);
      return;
    }
  }
  for (const v of todo) {
    await search([v]).catch((err) => known.set(keyOf(v), err));
  }
}
const exact = (known, field, value) => {
  const hit = known.get(`${field}:${code(value)}`);
  if (hit instanceof Error) throw hit;
  return hit || [];
};

// How many variants of the source store carry it. Drafts and archived products
// (a duplicate being prepared, last year's) only count when nothing else does.
const OFF = new Set(["DRAFT", "ARCHIVED"]);
const inUse = (nodes) => {
  const live = nodes.filter((n) => !OFF.has(n.product?.status));
  return live.length ? live : nodes;
};

// item: { id, sku, variant } of the source store; its SKU is in both maps
// → pickTargetVariant's answer
async function findTarget(source, target, { sku, variant }, onSource, here) {
  const barcode = variant?.barcode;
  const isCounterpart = (v) =>
    !!variant?.product?.handle && v.product?.handle === variant.product.handle && variantSignature(v) === variantSignature(variant);
  const field = code(sku) ? "sku" : "barcode";
  if (!code(sku)) await findExact(source, Q_SOURCE_VARIANTS, "barcode", [barcode], onSource);
  // never the stock of a draft or archived product while one in use has the SKU
  const own = code(sku) || code(barcode);
  if (own && OFF.has(variant?.product?.status)) {
    if (exact(onSource, field, own).some((n) => !OFF.has(n.product?.status))) {
      return { skip: "it is a draft or archived on the source store, and an active product there has the same SKU or barcode" };
    }
  }
  const bySku = code(sku) ? exact(here, "sku", sku) : [];
  let byBarcode = [];
  if (code(barcode) && !bySku.length) {
    await findExact(target, Q_TARGET_VARIANTS, "barcode", [barcode], here);
    await findExact(source, Q_SOURCE_VARIANTS, "barcode", [barcode], onSource);
    byBarcode = exact(here, "barcode", barcode);
    // one that another source variant reaches by its SKU belongs to that one
    await findExact(source, Q_SOURCE_VARIANTS, "sku", byBarcode.map((v) => v.sku), onSource);
    byBarcode = byBarcode.filter((v) => !code(v.sku) || code(v.sku) === code(sku) || !exact(onSource, "sku", v.sku).length);
  }
  return pickTargetVariant({
    sku,
    barcode,
    candidatesBySku: bySku,
    candidatesByBarcode: byBarcode,
    sourceSkuCount: code(sku) ? Math.max(1, inUse(exact(onSource, "sku", sku)).length) : 1,
    sourceBarcodeCount: byBarcode.length ? Math.max(1, inUse(exact(onSource, "barcode", barcode)).length) : 1,
    isCounterpart,
  });
}

function levelsOf(nodes) {
  const out = {};
  for (const l of nodes || []) {
    const q = l.quantities?.find((x) => x.name === "available")?.quantity;
    out[l.location?.id] = q;
  }
  return out;
}

// again: the one-time approval didn't cover this, and is over
async function pause(settings, reason, again = false) {
  await db.liveInventorySync.update({
    where: { id: settings.id },
    data: { pausedAt: new Date(), pauseReason: reason.slice(0, 400), lastRunAt: new Date(), lastSummary: LIVE_PAUSED_SUMMARY,
      queuedZeros: null, zerosCountedAt: null, ...(again ? { approvedAt: null, approvedZeros: null } : {}) },
  });
  try {
    const to = await mailAddress(settings);
    if (to) await notifyLiveStockPaused({ to, shop: settings.ownerShop, sourceShop: settings.sourceShop, reason });
  } catch (err) {
    console.error("[live-stock] pause mail failed:", err);
  }
}

// ── The queue ────────────────────────────────────────────────────────────────
// A row moves from PendingInventorySync to InFlightInventorySync while it is
// worked on, and leaves that only when it was written, decided against, or put
// back. So a change survives a failed write and a server that stops.
//
// The delete is the claim: two Fly machines tick at once, and only the one
// whose DELETE removed a row may write it — otherwise both write, and the
// slower one can put back a stale stock level. A change that comes in
// meanwhile queues the item again, as a new row.
async function claimRows(rows) {
  return db.$transaction(async (tx) => {
    const taken = await tx.$queryRaw`
      DELETE FROM "PendingInventorySync" WHERE id = ANY(${rows.map((r) => r.id)}::text[]) RETURNING id`;
    const ids = new Set(taken.map((r) => r.id));
    const mine = rows.filter((r) => ids.has(r.id));
    if (mine.length) {
      await tx.inFlightInventorySync.createMany({
        data: mine.map((r) => ({
          id: r.id,
          ownerShop: r.ownerShop,
          sourceShop: r.sourceShop,
          inventoryItemId: r.inventoryItemId,
          createdAt: r.createdAt,
          attempts: r.attempts || 0,
        })),
      });
    }
    return mine;
  });
}

// Puts claimed rows back on the queue (one queued again meanwhile wins).
// now: count it as a failed try and wait before the next.
async function putBack(rows, now = null) {
  if (!rows.length) return;
  await db.$transaction(async (tx) => {
    await tx.inFlightInventorySync.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
    await tx.pendingInventorySync.createMany({ data: requeueRows(rows, now), skipDuplicates: true });
  });
}

const isDue = (now) => ({ OR: [{ notBefore: null }, { notBefore: { lte: now } }] });

// Writes stock levels. Shopify refuses a whole call for one bad quantity, so a
// refused batch is halved until the bad ones stand alone.
// → { written: [w], refused: [{ w, error }], later: [{ w, error }] }
// stillMine(writes) → the ones whose claim this server still holds.
async function writeLevels(target, writes, problems, stillMine) {
  const out = { written: [], refused: [], later: [] };
  let calls = 0;
  let stop = null;
  const send = async (wanted) => {
    const batch = await stillMine(wanted);
    if (!batch.length) return;
    if (stop || calls >= MAX_SET_CALLS) {
      for (const w of batch) out.later.push({ w, error: stop || "not reached in this round" });
      return;
    }
    calls++;
    let refused;
    try {
      const d = await gql(target, M_SET, {
        input: {
          name: "available",
          reason: "correction",
          quantities: batch.map((w) => ({
            inventoryItemId: w.inventoryItemId,
            locationId: w.locationId,
            quantity: w.quantity,
            changeFromQuantity: null,
          })),
        },
        key: randomUUID(),
      });
      refused = errText(d?.inventorySetQuantities?.userErrors);
      if (!refused) {
        out.written.push(...batch);
        return;
      }
    } catch (err) {
      const why = String(err.message).slice(0, 200);
      // no answer, or no permission: about the store, not about one item
      if (classifyGqlError(err) !== "fatal" || /access denied|access scope|permission/i.test(why)) {
        stop = why;
        for (const w of batch) out.later.push({ w, error: why });
        return;
      }
      refused = why;
    }
    await sleep(300);
    if (batch.length === 1) {
      out.refused.push({ w: batch[0], error: problems.get(batch[0]) || refused });
      return;
    }
    const half = Math.ceil(batch.length / 2);
    await send(batch.slice(0, half));
    await send(batch.slice(half));
  };
  for (let i = 0; i < writes.length; i += 100) {
    await send(writes.slice(i, i + 100));
    await sleep(300);
  }
  return out;
}

// One pair, one tick. Exported for the test harness.
export async function drainLivePair(settings, settledBefore) {
  const { ownerShop, sourceShop } = settings;
  const conn = await getVerifiedConnection(ownerShop, sourceShop);
  const usage = await getUsage(ownerShop);
  if (!conn || !planHas(usage.plan, "liveInventory")) {
    await db.pendingInventorySync.deleteMany({ where: { ownerShop, sourceShop } });
    await db.liveInventorySync.update({
      where: { id: settings.id },
      data: {
        enabled: false,
        lastSummary: !conn
          ? "Turned off — this store pairing was removed."
          : "Turned off — live stock sync is on the Growth and Pro plans.",
      },
    });
    forgetLiveSourceCache();
    return "dropped";
  }

  // an item another server is writing right now waits for it to finish
  const busy = await db.inFlightInventorySync.findMany({
    where: { ownerShop, sourceShop },
    select: { inventoryItemId: true },
  });
  const queued = await db.pendingInventorySync.findMany({
    where: {
      ownerShop,
      sourceShop,
      createdAt: { lt: settledBefore },
      inventoryItemId: { notIn: busy.map((b) => b.inventoryItemId) },
      ...isDue(new Date()),
    },
    orderBy: { createdAt: "asc" },
    take: ITEMS_PER_TICK,
  });
  if (!queued.length) return "none";
  // what the merchant approved goes on its own, so a later change that looks
  // unsafe can't hold it up
  const approved = (r) => !!settings.approvedAt && r.createdAt <= settings.approvedAt;
  const rows = await claimRows(queued.filter((r) => approved(r) === approved(queued[0])));
  if (!rows.length) return "none";
  const claim = { open: true };
  try {
    return await drainClaimed(settings, rows, claim);
  } catch (err) {
    // e.g. no token right now: nothing of this batch is lost
    if (claim.open) await putBack(rows, new Date()).catch((e) => console.error("[live-stock] requeue failed:", e?.message));
    throw err;
  }
}

// The source store gave nothing at all: no token for it, or no read answered.
class SourceDown extends Error {
  constructor(cause) {
    super(String(cause?.message || cause?.statusText || cause || "no answer").slice(0, 160));
  }
}

// Says so on the Rules page (and, after an hour, once by mail): the queued
// changes are kept and would otherwise wait without a word.
async function sourceIsDown(settings, reason, now = new Date()) {
  const since = settings.sourceDownSince || now;
  await db.liveInventorySync.update({
    where: { id: settings.id },
    data: {
      sourceDownSince: since,
      lastRunAt: now,
      lastSummary: `Can't reach the source store since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")} UTC. Stock changes are kept and copied once it answers.`,
    },
  });
  if (settings.sourceDownMailAt || now - new Date(since) < SOURCE_DOWN_MAIL_MS) return;
  await mailOnce(settings, "sourceDownMailAt", {
    subject: "Live stock sync can't reach the source store",
    title: "Live stock sync can't reach the source store",
    text: `Since ${new Date(since).toUTCString()} the app gets no answer from ${settings.sourceShop}, so its stock changes aren't copied into ${settings.ownerShop}. They are kept, and copied once it answers again.`,
    detail: reason,
    todo: `Open the app once on ${settings.sourceShop}: that renews its access. If the app was removed there, install it again.`,
  });
}

// One mail per problem: the time it went out is the claim, so two servers
// don't both send it. `field` is set back to null when the problem is over.
async function mailOnce(settings, field, mail) {
  try {
    const to = await mailAddress(settings);
    if (!to) return;
    const { count } = await db.liveInventorySync.updateMany({ where: { id: settings.id, [field]: null }, data: { [field]: new Date() } });
    if (count) await notifyLiveStockProblem({ to, shop: settings.ownerShop, ...mail });
  } catch (err) {
    console.error("[live-stock] mail failed:", err?.message || err);
  }
}

async function mailAddress({ ownerShop, sourceShop }) {
  const [schedule, contact] = await Promise.all([
    db.syncSchedule.findFirst({ where: { ownerShop, sourceShop, notify: true } }),
    db.merchantContact.findUnique({ where: { shop: ownerShop } }),
  ]);
  return schedule?.notifyEmail || (contact?.uninstalledAt ? null : contact?.email) || null;
}

// Reads both stores for queue rows; writes nothing. items[i] belongs to rows[i].
// → { items, answered: did the source store answer at all, lastError }
async function readItems(source, target, rows) {
  const items = []; // items[i] belongs to rows[i]
  const onSource = new Map(); // exact SKU / barcode hits of each store
  const here = new Map();
  const NO_ANSWER = "the source store didn't answer";
  const short = (err) => String(err?.message || err).slice(0, 60);
  let answered = false;
  let lastError = null;
  for (let i = 0; i < rows.length; i += READ_BATCH) {
    const part = rows.slice(i, i + READ_BATCH);
    const ids = part.map((r) => `gid://shopify/InventoryItem/${r.inventoryItemId}`);
    let nodes = [];
    try {
      nodes = (await gql(source, Q_SOURCE_ITEMS, { ids }))?.nodes || [];
      answered = true;
    } catch (err) {
      lastError = err;
      for (const id of ids) items.push({ label: id.split("/").pop(), skip: NO_ANSWER, again: true });
      continue;
    }
    const skus = nodes.filter((n) => n?.tracked).map((n) => n.sku);
    await findExact(source, Q_SOURCE_VARIANTS, "sku", skus, onSource);
    await findExact(target, Q_TARGET_VARIANTS, "sku", skus, here);
    const matched = []; // { item, variantId }: its stock here is read below
    for (let k = 0; k < ids.length; k++) {
      const n = nodes[k];
      if (!n?.id) {
        items.push({ label: ids[k].split("/").pop(), skip: "not on the source store any more" });
        continue;
      }
      const variant = n.variants?.nodes?.[0];
      const item = { label: variant?.displayName || n.sku || ids[k].split("/").pop() };
      items.push(item);
      if (!n.tracked) {
        item.skip = "stock isn't tracked on the source store";
        continue;
      }
      try {
        const picked = await findTarget(source, target, { sku: n.sku, variant }, onSource, here);
        if (picked.skip) {
          item.skip = picked.skip;
          if (picked.ambiguous) item.ambiguous = picked.code;
          continue;
        }
        item.codes = [`SKU ${code(n.sku)}`, `barcode ${code(variant?.barcode)}`];
        matched.push({ item, variantId: picked.match.id });
      } catch (err) {
        Object.assign(item, { skip: `couldn't look up its SKU or barcode (${short(err)})`, again: true });
        continue;
      }
      try {
        const levels = await allLevelNodes(
          source,
          n.id,
          (n.inventoryLevels?.edges || []).map((e) => e.node),
          n.inventoryLevels?.pageInfo,
        );
        item.sourceLevels = levels.map((l) => ({
          locationId: l.location?.id,
          available: l.quantities?.find((x) => x.name === "available")?.quantity ?? null,
        }));
      } catch {
        // a partial level list would under-count a merged location
        Object.assign(item, { skip: NO_ANSWER, again: true });
      }
    }
    const want = matched.filter((m) => !m.item.skip);
    if (want.length) {
      let stock = null;
      let why = null;
      try {
        stock = (await gql(target, Q_TARGET_STOCK, { ids: want.map((m) => m.variantId) }))?.nodes || [];
      } catch (err) {
        why = err;
      }
      for (const { item, variantId } of want) {
        try {
          if (why) throw why;
          const inv = stock.find((v) => v?.id === variantId)?.inventoryItem;
          if (!inv) throw new Error("its stock wasn't returned");
          item.target = {
            inventoryItemId: inv.id,
            tracked: inv.tracked,
            levels: levelsOf(await allLevelNodes(target, inv.id, inv.inventoryLevels?.nodes, inv.inventoryLevels?.pageInfo)),
          };
        } catch (err) {
          Object.assign(item, { skip: `couldn't read this store (${short(err)})`, again: true });
        }
      }
    }
    await sleep(200);
  }
  return { items, answered, lastError };
}

// claim.open: the rows are still to be put back or removed
async function drainClaimed(settings, rows, claim) {
  const { ownerShop, sourceShop } = settings;
  const { admin: source } = await unauthenticated.admin(sourceShop).catch((err) => {
    throw new SourceDown(err);
  });
  const { admin: target } = await unauthenticated.admin(ownerShop);
  const locationMap = parseLocationMap(settings.locationMapJson);
  const { items, answered, lastError } = await readItems(source, target, rows);
  if (!answered) throw new SourceDown(lastError);
  items.forEach((it, i) => { it.approved = !!settings.approvedAt && rows[i].createdAt <= settings.approvedAt; });
  if (settings.sourceDownSince) {
    await db.liveInventorySync.update({ where: { id: settings.id }, data: { sourceDownSince: null, sourceDownMailAt: null } });
  }

  const plan = planInventoryWrites(items, locationMap, settings);
  if (plan.pause) {
    // kept for after Resume, like the changes that come in meanwhile
    await putBack(rows);
    claim.open = false;
    await pause(settings, plan.pause, plan.approvalUsedUp);
    return "paused";
  }

  // Right before each write: a server this slow may have lost its claim to
  // another one (CLAIM_STALE_MS), which has written a newer value since. Asking
  // also renews the claim, for longer than one request can take.
  const rowOf = new Map(items.map((it, i) => [it.target?.inventoryItemId, rows[i].id]));
  const stillMine = async (writes) => {
    const ids = [...new Set(writes.map((w) => rowOf.get(w.inventoryItemId)))];
    const { count } = await db.inFlightInventorySync.updateMany({ where: { id: { in: ids } }, data: { claimedAt: new Date() } });
    if (count === ids.length) return writes;
    const mine = new Set((await db.inFlightInventorySync.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id));
    return writes.filter((w) => mine.has(rowOf.get(w.inventoryItemId)));
  };
  plan.writes = plan.writes.length ? await stillMine(plan.writes) : [];

  // Take the zeros from the number the merchant confirmed before writing them:
  // both servers can work on one approval. What isn't written is given back.
  const zeros = items[0]?.approved ? plan.writes.filter(dropsToZero).length : 0;
  const approval = { id: settings.id, approvedAt: settings.approvedAt };
  if (zeros) {
    const { count } = await db.liveInventorySync.updateMany({
      where: { ...approval, approvedZeros: { gte: zeros } },
      data: { approvedZeros: { increment: -zeros } },
    });
    if (!count) {
      await putBack(rows);
      claim.open = false;
      const now = await db.liveInventorySync.findFirst({ where: approval, select: { approvedZeros: true } });
      await pause(settings, tooManyZeros(zeros, now?.approvedZeros || 0), true);
      return "paused";
    }
  }

  const activity = [];
  const note = (label, error) => activity.push({ at: new Date().toISOString(), label, error });
  // why tracking or stocking an item didn't work: the better reason when its
  // quantity is then refused
  const problems = new Map();
  const attempt = async (writes, run) => {
    let why;
    try {
      const d = await run();
      why = errText(Object.values(d || {})[0]?.userErrors);
    } catch (err) {
      why = String(err.message).slice(0, 200);
    }
    if (why) for (const w of writes) problems.set(w, why);
  };
  // turn tracking on / stock the variant at a location it isn't stocked at yet
  for (const it of items) {
    if (!it.target || it.target.tracked !== false) continue;
    const mine = plan.writes.filter((w) => w.inventoryItemId === it.target.inventoryItemId);
    if (mine.length) await attempt(mine, () => gql(target, M_TRACK, { id: it.target.inventoryItemId, input: { tracked: true } }));
  }
  for (const w of plan.writes) {
    if (w.from === null) {
      await attempt([w], () => gql(target, M_ACTIVATE, { inventoryItemId: w.inventoryItemId, locationId: w.locationId, key: randomUUID() }));
    }
  }
  const result = await writeLevels(target, plan.writes, problems, stillMine);
  const written = result.written.length;
  const unused = zeros - result.written.filter(dropsToZero).length;
  if (zeros && unused > 0) {
    await db.liveInventorySync.updateMany({ where: approval, data: { approvedZeros: { increment: unused } } });
  }
  const failed = result.refused.length + result.later.length;
  for (const w of result.written) {
    activity.push({ at: new Date().toISOString(), label: w.label, from: w.from, to: w.quantity, location: w.locationId });
  }

  // What happens to each queued change now: done, or tried again later. Its
  // first failure and giving up are shown, not every try in between.
  const failures = new Map([
    ...result.later.map((f) => [f.w.inventoryItemId, { ...f, max: MAX_TRIES.temporary }]),
    ...result.refused.map((f) => [f.w.inventoryItemId, { ...f, max: MAX_TRIES.refused }]),
  ]);
  const again = [];
  const notes = new Map(); // one line per reason when many items share it
  rows.forEach((row, i) => {
    const item = items[i];
    const f = failures.get(item.target?.inventoryItemId) || (item.again && { max: MAX_TRIES.temporary, error: item.skip });
    if (!f) return;
    const tries = (row.attempts || 0) + 1;
    const over = tries >= f.max;
    if (!over) again.push(row);
    if (over) note(item.label, `Gave up after ${tries} tries: ${f.error}`);
    else if (tries === 1) notes.set(f.error, [...(notes.get(f.error) || []), item.label]);
  });
  for (const [error, labels] of notes) note(labels.length > 3 ? `${labels.length} change(s) not written` : labels.join(", "), error);
  await putBack(again, new Date());
  await db.inFlightInventorySync.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  claim.open = false;

  // told above (tried again) or below (a SKU that is used twice)
  const elsewhere = new Set(items.filter((i) => i.again || i.ambiguous).map((i) => i.skip));
  const skipped = plan.skipped.filter((x) => !elsewhere.has(x.reason));
  const unclear = new Map(items.filter((i) => i.ambiguous).map((i) => [i.ambiguous, i.skip]));
  const clear = new Set(items.flatMap((i) => i.codes || []));
  let shared = null;

  const summary = `${written} updated · ${plan.unchanged} already right · ${plan.skipped.length} skipped${failed ? ` · ${failed} failed` : ""}`;
  // Read and write the log under a row lock: both machines can drain this
  // pair in the same minute (each with the rows it claimed), and a plain
  // read-then-write let the slower one overwrite the other's entries.
  await db.$transaction(async (tx) => {
    const [fresh] = await tx.$queryRaw`
      SELECT "activityJson" FROM "LiveInventorySync" WHERE id = ${settings.id} FOR UPDATE`;
    let before = parseActivity(fresh?.activityJson);
    for (const s of skipped.slice(0, 10)) {
      if (before.some((a) => a.label === s.label && a.skipped === s.reason)) continue; // said already
      activity.push({ at: new Date().toISOString(), label: s.label, skipped: s.reason });
    }
    shared = sharedSkuLine(before, unclear, clear);
    if (shared.changed) {
      before = before.filter((a) => !a.shared);
      if (shared.line) activity.push(shared.line);
    } else if (shared.line) {
      // moved up, so the list's length limit doesn't drop it
      before = [shared.line, ...before.filter((a) => !a.shared)];
    }
    await tx.liveInventorySync.update({
      where: { id: settings.id },
      data: {
        lastRunAt: new Date(),
        lastSummary: summary,
        activityJson: JSON.stringify([...activity.reverse(), ...before].slice(0, ACTIVITY_MAX)),
      },
    });
  });
  if (shared.line && !settings.sharedSkuMailAt) {
    await mailOnce(settings, "sharedSkuMailAt", {
      subject: "Live stock sync: some SKUs are used more than once",
      title: "The stock of some variants isn't copied",
      text: `Live stock sync from ${settings.sourceShop} finds variants by their SKU. These are on more than one variant, so it isn't clear which one is meant, and their stock is left as it is.`,
      detail: `${shared.line.label}: ${shared.line.skipped}`,
      todo: "Everything else is copied as usual.",
    });
  } else if (!shared.line && settings.sharedSkuMailAt) {
    await db.liveInventorySync.update({ where: { id: settings.id }, data: { sharedSkuMailAt: null } });
  }
  return summary;
}

// All SKUs (and barcodes) that are used twice, in one activity line: what an
// earlier line said, plus unclear (code → reason), minus what is clear now.
// → { line: entry | null, changed }
const SHARED_MAX = 200;
function sharedSkuLine(before, unclear, clear) {
  const old = before.find((a) => a.shared);
  const was = old?.shared || [];
  const all = [...new Set([...was, ...unclear.keys()])].filter((c) => !clear.has(c)).slice(0, SHARED_MAX);
  if (!all.length) return { line: null, changed: !!old };
  if (old && all.length === was.length && all.every((c, i) => c === was[i])) return { line: old, changed: false };
  const fix = "give each variant its own SKU, or the product the same handle and options on both stores";
  const reason = all.length === 1 && unclear.get(all[0]);
  return {
    changed: true,
    line: {
      at: new Date().toISOString(),
      label: all.length <= 5 ? all.join(", ") : `${all.slice(0, 5).join(", ")} and ${all.length - 5} more`,
      skipped: reason
        ? `${reason}. Its stock isn't copied: ${fix}`
        : `on more than one variant each, so their stock isn't copied: ${fix}`,
      shared: all,
    },
  };
}

// A slow tick must not overlap the next one on this machine.
let draining = false;
// Exported for the ticker.
export async function runDueLiveInventory() {
  if (draining) return [];
  draining = true;
  try {
    return await runDue();
  } finally {
    draining = false;
  }
}

async function runDue() {
  const now = new Date();
  const settledBefore = new Date(now.getTime() - SETTLE_MS);
  // what a server that stopped had claimed; counted as a try, so a batch that
  // stops every server can't go round forever
  const stranded = await db.inFlightInventorySync.findMany({
    where: { claimedAt: { lt: new Date(now.getTime() - CLAIM_STALE_MS) } },
    take: 1000,
  });
  await putBack(stranded, now);
  const pairs = await db.pendingInventorySync.findMany({
    where: { createdAt: { lt: settledBefore }, ...isDue(now) },
    distinct: ["ownerShop", "sourceShop"],
    select: { ownerShop: true, sourceShop: true },
  });
  const results = [];
  for (const { ownerShop, sourceShop } of pairs) {
    const settings = await getLiveSettings(ownerShop, sourceShop);
    if (settings?.enabled && settings.pausedAt) continue; // waits for Resume
    if (!settings?.enabled) {
      await db.pendingInventorySync.deleteMany({ where: { ownerShop, sourceShop } });
      continue;
    }
    try {
      results.push({ shop: ownerShop, outcome: await drainLivePair(settings, settledBefore) });
    } catch (err) {
      if (err instanceof SourceDown) await sourceIsDown(settings, err.message, now).catch((e) => console.error("[live-stock]", e?.message || e));
      results.push({ shop: ownerShop, outcome: `failed: ${String(err?.message || err).slice(0, 160)}` });
    }
  }
  return results;
}
