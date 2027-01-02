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
import { notifyLiveStockPaused } from "./notify.server";
import {
  pickTargetVariant,
  planInventoryWrites,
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
    select: { ownerShop: true },
  });
  if (!owners.length) return;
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
          barcode title displayName selectedOptions { name value } product { handle }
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

// who else carries a SKU or barcode on the source store
const Q_SOURCE_VARIANTS = `#graphql
  query LiveSourceVariants($q: String!, $cursor: String) {
    productVariants(first: 250, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { id sku barcode }
    }
  }`;

const Q_TARGET_VARIANTS = `#graphql
  query LiveTargetVariants($q: String!, $cursor: String) {
    productVariants(first: 5, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id sku barcode title
        selectedOptions { name value }
        product { handle }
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
  throw new Error("too many similar variants to check");
}

// How many variants of the source store carry each SKU (or barcode), kept in
// `known` for the rest of the tick. field: "sku" | "barcode"
async function countOnSource(source, field, values, known) {
  const keyOf = (v) => `${field}:${v}`;
  const todo = [...new Set(values.map(code).filter(Boolean))].filter((v) => !known.has(keyOf(v)));
  if (!todo.length) return;
  const found = await findVariants(source, Q_SOURCE_VARIANTS, todo.map((v) => `${field}:${qv(v)}`).join(" OR "));
  for (const v of todo) known.set(keyOf(v), new Set(found.filter((n) => code(n[field]) === v).map((n) => n.id)).size);
}

// item: { sku, variant } of the source store → pickTargetVariant's answer
async function findTarget(source, target, { sku, variant }, known) {
  const barcode = variant?.barcode;
  const isCounterpart = (v) =>
    !!variant?.product?.handle && v.product?.handle === variant.product.handle && variantSignature(v) === variantSignature(variant);
  const bySku = code(sku) ? await findVariants(target, Q_TARGET_VARIANTS, `sku:${qv(sku)}`) : [];
  let byBarcode = [];
  if (code(barcode) && !bySku.some((v) => code(v.sku) === code(sku))) {
    byBarcode = await findVariants(target, Q_TARGET_VARIANTS, `barcode:${qv(barcode)}`);
    await countOnSource(source, "barcode", [barcode], known);
    // one that another source variant reaches by its SKU belongs to that one
    await countOnSource(source, "sku", byBarcode.map((v) => v.sku), known);
    byBarcode = byBarcode.filter((v) => code(v.sku) === code(sku) || !known.get(`sku:${code(v.sku)}`));
  }
  return pickTargetVariant({
    sku,
    barcode,
    candidatesBySku: bySku,
    candidatesByBarcode: byBarcode,
    sourceSkuCount: known.get(`sku:${code(sku)}`) ?? 1,
    sourceBarcodeCount: known.get(`barcode:${code(barcode)}`) ?? 1,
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

async function pause(settings, reason) {
  await db.liveInventorySync.update({
    where: { id: settings.id },
    data: { pausedAt: new Date(), pauseReason: reason.slice(0, 400), lastRunAt: new Date(), lastSummary: LIVE_PAUSED_SUMMARY },
  });
  try {
    const [schedule, contact] = await Promise.all([
      db.syncSchedule.findFirst({ where: { ownerShop: settings.ownerShop, sourceShop: settings.sourceShop, notify: true } }),
      db.merchantContact.findUnique({ where: { shop: settings.ownerShop } }),
    ]);
    const to = schedule?.notifyEmail || (contact?.uninstalledAt ? null : contact?.email);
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
async function writeLevels(target, writes, problems) {
  const out = { written: [], refused: [], later: [] };
  let calls = 0;
  let stop = null;
  const send = async (batch) => {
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
  const rows = await claimRows(queued);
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

// claim.open: the rows are still to be put back or removed
async function drainClaimed(settings, rows, claim) {
  const { ownerShop, sourceShop } = settings;
  const { admin: source } = await unauthenticated.admin(sourceShop);
  const { admin: target } = await unauthenticated.admin(ownerShop);
  const locationMap = parseLocationMap(settings.locationMapJson);

  const items = []; // items[i] belongs to rows[i]
  const known = new Map(); // SKU / barcode counts of the source store
  for (let i = 0; i < rows.length; i += READ_BATCH) {
    const ids = rows.slice(i, i + READ_BATCH).map((r) => `gid://shopify/InventoryItem/${r.inventoryItemId}`);
    let nodes = [];
    try {
      nodes = (await gql(source, Q_SOURCE_ITEMS, { ids }))?.nodes || [];
    } catch {
      for (const id of ids) items.push({ label: id.split("/").pop(), sourceLevels: null, again: true });
      continue;
    }
    try {
      await countOnSource(source, "sku", nodes.filter((n) => n?.tracked).map((n) => n.sku), known);
    } catch (err) {
      const skip = `couldn't check whether its SKU is used twice (${String(err.message).slice(0, 60)})`;
      nodes.forEach((n, k) => items.push({ label: n?.sku || ids[k].split("/").pop(), skip, again: true }));
      continue;
    }
    for (let k = 0; k < ids.length; k++) {
      const n = nodes[k];
      if (!n?.id) {
        items.push({ label: ids[k].split("/").pop(), sourceLevels: null });
        continue;
      }
      const variant = n.variants?.nodes?.[0];
      const label = variant?.displayName || n.sku || ids[k].split("/").pop();
      if (!n.tracked) {
        items.push({ label, skip: "stock isn't tracked on the source store" });
        continue;
      }
      let sourceNodes;
      try {
        sourceNodes = await allLevelNodes(
          source,
          n.id,
          (n.inventoryLevels?.edges || []).map((e) => e.node),
          n.inventoryLevels?.pageInfo,
        );
      } catch {
        // a partial level list would under-count a merged location
        items.push({ label, sourceLevels: null, again: true });
        continue;
      }
      const sourceLevels = sourceNodes.map((l) => ({
        locationId: l.location?.id,
        available: l.quantities?.find((x) => x.name === "available")?.quantity ?? null,
      }));
      try {
        const picked = await findTarget(source, target, { sku: n.sku, variant }, known);
        if (picked.skip) {
          items.push({ label, skip: picked.skip, ...(picked.ambiguous ? { ambiguous: picked.code } : {}) });
          continue;
        }
        const inv = picked.match.inventoryItem;
        const targetNodes = await allLevelNodes(target, inv.id, inv.inventoryLevels?.nodes, inv.inventoryLevels?.pageInfo);
        items.push({
          label,
          sourceLevels,
          target: {
            inventoryItemId: inv.id,
            tracked: inv.tracked,
            levels: levelsOf(targetNodes),
          },
        });
      } catch (err) {
        items.push({ label, skip: `couldn't read this store (${String(err.message).slice(0, 60)})`, again: true });
      }
    }
    await sleep(200);
  }

  const plan = planInventoryWrites(items, locationMap, settings);
  if (plan.pause) {
    // kept for after Resume, like the changes that come in meanwhile
    await putBack(rows);
    claim.open = false;
    await pause(settings, plan.pause);
    return "paused";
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
  const result = await writeLevels(target, plan.writes, problems);
  const written = result.written.length;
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
    const f = failures.get(item.target?.inventoryItemId) || (item.again && { max: MAX_TRIES.temporary, error: null });
    if (!f) return;
    const tries = (row.attempts || 0) + 1;
    const over = tries >= f.max;
    if (!over) again.push(row);
    if (over) note(item.label, `Gave up after ${tries} tries: ${f.error || item.skip || "the source store didn't answer"}`);
    else if (tries === 1 && f.error) notes.set(f.error, [...(notes.get(f.error) || []), item.label]);
  });
  for (const [error, labels] of notes) note(labels.length > 3 ? `${labels.length} change(s) not written` : labels.join(", "), error);
  await putBack(again, new Date());
  await db.inFlightInventorySync.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  claim.open = false;

  // a SKU that is used twice: one line per SKU, not one per change
  const unclear = new Map(items.filter((i) => i.ambiguous).map((i) => [i.skip, i.ambiguous]));
  for (const s of plan.skipped.filter((x) => !unclear.has(x.reason)).slice(0, 10)) {
    activity.push({ at: new Date().toISOString(), label: s.label, skipped: s.reason });
  }

  const summary = `${written} updated · ${plan.unchanged} already right · ${plan.skipped.length} skipped${failed ? ` · ${failed} failed` : ""}`;
  // Read and write the log under a row lock: both machines can drain this
  // pair in the same minute (each with the rows it claimed), and a plain
  // read-then-write let the slower one overwrite the other's entries.
  await db.$transaction(async (tx) => {
    const [fresh] = await tx.$queryRaw`
      SELECT "activityJson" FROM "LiveInventorySync" WHERE id = ${settings.id} FOR UPDATE`;
    const before = parseActivity(fresh?.activityJson);
    for (const [reason, label] of unclear) {
      if (!before.some((a) => a.skipped && a.label === label)) {
        activity.push({
          at: new Date().toISOString(),
          label,
          skipped: `${reason}. Its stock isn't copied: give each variant its own SKU, or the product the same handle and options on both stores`,
        });
      }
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
  return summary;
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
      results.push({ shop: ownerShop, outcome: `failed: ${String(err?.message || err).slice(0, 160)}` });
    }
  }
  return results;
}
