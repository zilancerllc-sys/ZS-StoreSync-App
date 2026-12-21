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
import { gql, sleep } from "./migrator.server";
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
} from "./lib/inventory-guards.js";
import { instantSyncCycle } from "./lib/instant-sync-graph.js";

const SETTLE_MS = 20 * 1000;
const ITEMS_PER_TICK = 100; // per pair, per minute — the rate limit
const READ_BATCH = 10;
const ACTIVITY_MAX = 50;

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
  const owners = await db.liveInventorySync.findMany({
    where: { sourceShop, enabled: true, pausedAt: null },
    select: { ownerShop: true },
  });
  if (!owners.length) return;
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
        variants(first: 1) { nodes { barcode title displayName } }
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

const Q_TARGET_VARIANTS = `#graphql
  query LiveTargetVariants($q: String!) {
    productVariants(first: 5, query: $q) {
      nodes {
        id sku barcode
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

async function findTarget(target, sku, barcode) {
  const bySku = sku ? (await gql(target, Q_TARGET_VARIANTS, { q: `sku:${qv(sku)}` }))?.productVariants?.nodes || [] : [];
  let byBarcode = [];
  const skuHit = bySku.filter((v) => String(v.sku || "").trim() === String(sku || "").trim());
  if (!skuHit.length && barcode) {
    byBarcode = (await gql(target, Q_TARGET_VARIANTS, { q: `barcode:${qv(barcode)}` }))?.productVariants?.nodes || [];
  }
  return pickTargetVariant({ sku, barcode, candidatesBySku: bySku, candidatesByBarcode: byBarcode });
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
  await db.pendingInventorySync.deleteMany({ where: { ownerShop: settings.ownerShop, sourceShop: settings.sourceShop } });
  forgetLiveSourceCache();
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

  let rows = await db.pendingInventorySync.findMany({
    where: { ownerShop, sourceShop, createdAt: { lt: settledBefore } },
    orderBy: { createdAt: "asc" },
    take: ITEMS_PER_TICK,
  });
  if (!rows.length) return "none";
  // Taken off the queue first: a later change re-queues the item, so one bad
  // item can never block the queue. The delete is also the claim: two Fly
  // machines tick at once, and only the one whose DELETE removed a row may
  // write it — otherwise both write, and the slower one can put back a stale
  // stock level.
  const claimed = await db.$queryRaw`
    DELETE FROM "PendingInventorySync" WHERE id = ANY(${rows.map((r) => r.id)}::text[]) RETURNING id`;
  const claimedIds = new Set(claimed.map((r) => r.id));
  rows = rows.filter((r) => claimedIds.has(r.id));
  if (!rows.length) return "none";

  let source;
  let target;
  try {
    ({ admin: source } = await unauthenticated.admin(sourceShop));
    ({ admin: target } = await unauthenticated.admin(ownerShop));
  } catch (err) {
    // no token right now: the claimed items go back on the queue (an item
    // queued again meanwhile is already there), so the change isn't lost
    await db.pendingInventorySync.createMany({
      data: requeueRows(rows),
      skipDuplicates: true,
    }).catch((e) => console.error("[live-stock] requeue failed:", e?.message));
    throw err;
  }
  const locationMap = parseLocationMap(settings.locationMapJson);

  const items = [];
  for (let i = 0; i < rows.length; i += READ_BATCH) {
    const ids = rows.slice(i, i + READ_BATCH).map((r) => `gid://shopify/InventoryItem/${r.inventoryItemId}`);
    let nodes = [];
    try {
      nodes = (await gql(source, Q_SOURCE_ITEMS, { ids }))?.nodes || [];
    } catch {
      for (const id of ids) items.push({ label: id.split("/").pop(), sourceLevels: null });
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
        items.push({ label, sourceLevels: null });
        continue;
      }
      const sourceLevels = sourceNodes.map((l) => ({
        locationId: l.location?.id,
        available: l.quantities?.find((x) => x.name === "available")?.quantity ?? null,
      }));
      try {
        const picked = await findTarget(target, n.sku, variant?.barcode);
        if (picked.skip) {
          items.push({ label, skip: picked.skip });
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
        items.push({ label, skip: `couldn't read this store (${String(err.message).slice(0, 60)})` });
      }
    }
    await sleep(200);
  }

  const plan = planInventoryWrites(items, locationMap, settings);
  if (plan.pause) {
    await pause(settings, plan.pause);
    return "paused";
  }

  let written = 0;
  let failed = 0;
  const activity = [];
  // turn tracking on / stock the variant at a location it isn't stocked at yet
  for (const it of items) {
    if (it.target && it.target.tracked === false && plan.writes.some((w) => w.inventoryItemId === it.target.inventoryItemId)) {
      await gql(target, M_TRACK, { id: it.target.inventoryItemId, input: { tracked: true } }).catch(() => {});
    }
  }
  for (const w of plan.writes) {
    if (w.from === null) {
      await gql(target, M_ACTIVATE, { inventoryItemId: w.inventoryItemId, locationId: w.locationId, key: randomUUID() }).catch(() => {});
    }
  }
  for (let i = 0; i < plan.writes.length; i += 100) {
    const batch = plan.writes.slice(i, i + 100);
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
      const errs = d?.inventorySetQuantities?.userErrors || [];
      if (errs.length) {
        failed += batch.length;
        activity.push({ at: new Date().toISOString(), label: `${batch.length} change(s) not written`, error: errText(errs) });
      } else {
        written += batch.length;
        for (const w of batch) {
          activity.push({ at: new Date().toISOString(), label: w.label, from: w.from, to: w.quantity, location: w.locationId });
        }
      }
    } catch (err) {
      failed += batch.length;
      activity.push({ at: new Date().toISOString(), label: `${batch.length} change(s) not written`, error: String(err.message).slice(0, 200) });
    }
    await sleep(300);
  }
  for (const s of plan.skipped.slice(0, 10)) {
    activity.push({ at: new Date().toISOString(), label: s.label, skipped: s.reason });
  }

  const summary = `${written} updated · ${plan.unchanged} already right · ${plan.skipped.length} skipped${failed ? ` · ${failed} failed` : ""}`;
  // Read and write the log under a row lock: both machines can drain this
  // pair in the same minute (each with the rows it claimed), and a plain
  // read-then-write let the slower one overwrite the other's entries.
  await db.$transaction(async (tx) => {
    const [fresh] = await tx.$queryRaw`
      SELECT "activityJson" FROM "LiveInventorySync" WHERE id = ${settings.id} FOR UPDATE`;
    await tx.liveInventorySync.update({
      where: { id: settings.id },
      data: {
        lastRunAt: new Date(),
        lastSummary: summary,
        activityJson: JSON.stringify([...activity.reverse(), ...parseActivity(fresh?.activityJson)].slice(0, ACTIVITY_MAX)),
      },
    });
  });
  return summary;
}

// A slow tick must not overlap the next one on this machine.
let draining = false;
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
  const settledBefore = new Date(Date.now() - SETTLE_MS);
  const pairs = await db.pendingInventorySync.findMany({
    where: { createdAt: { lt: settledBefore } },
    distinct: ["ownerShop", "sourceShop"],
    select: { ownerShop: true, sourceShop: true },
  });
  const results = [];
  for (const { ownerShop, sourceShop } of pairs) {
    const settings = await getLiveSettings(ownerShop, sourceShop);
    if (!settings?.enabled || settings.pausedAt) {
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
