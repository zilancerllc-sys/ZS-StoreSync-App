// ═══════════════════════════════════════
//  ZS Store Sync & Backup — instant product sync
//
//  A products/create or products/update webhook from a source store queues the
//  product for every store that switched instant sync on for that source. The
//  queue is drained on the schedule ticker, after a short wait, so an edit
//  session or a bulk import becomes one run rather than a run per save.
// ═══════════════════════════════════════
import db from "./db.server";
import { getUsage, filterAllowedTypes } from "./credits.server";
import { planAllowsSchedule } from "./schedule-config";
import { getActiveJob, startMigrationJob } from "./jobs.server";
import { instantSyncCycle, instantSyncLoops } from "./lib/instant-sync-graph.js";

const SETTLE_MS = 45 * 1000;
const BATCH = 50;

export async function queueProductChange(sourceShop, productId) {
  if (!/^\d+$/.test(String(productId))) return;
  const owners = await db.storeConnection.findMany({
    where: { sourceShop, instantSync: true, authorized: true, codeVerified: true },
    select: { ownerShop: true },
  });
  if (!owners.length) return;
  await db.pendingProductSync.createMany({
    data: owners.map((o) => ({
      ownerShop: o.ownerShop,
      sourceShop,
      productId: String(productId),
    })),
    skipDuplicates: true,
  });
}

// pg_advisory_xact_lock key held while instant sync is switched on (any
// constant no other code uses; released when the transaction ends).
const INSTANT_SYNC_LOCK = 720260001;

export const LOOP_ERROR =
  "Instant sync can't be turned on: through your other stores' instant sync, changes would come back to this store and be copied around forever. Turn instant sync off on one store in that loop first.";

// Returns { error } (shown through t()) or null.
export async function setInstantSync(ownerShop, sourceShop, enabled) {
  if (enabled) {
    const usage = await getUsage(ownerShop);
    if (!planAllowsSchedule(usage.plan)) {
      return { error: "Instant sync isn't included on the Free plan. Upgrade to turn it on." };
    }
    // Check and switch-on happen in one transaction holding one app-wide
    // lock, so two stores turning it on at the same moment can't both pass
    // the loop check (A→B and B→A at once) and close a loop between them.
    return db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${INSTANT_SYNC_LOCK})`);
      // Each store's sync would count as a change on the other, forever.
      const reverse = await tx.storeConnection.findFirst({
        where: { ownerShop: sourceShop, sourceShop: ownerShop, instantSync: true },
      });
      if (reverse) {
        return { error: "Instant sync is already on in the other direction. Turn it off on that store first." };
      }
      // a longer loop through other stores (A→B→C→A) would do the same
      const edges = await tx.storeConnection.findMany({
        where: { instantSync: true },
        select: { ownerShop: true, sourceShop: true },
      });
      if (instantSyncCycle(edges, ownerShop, sourceShop)) {
        return { error: LOOP_ERROR };
      }
      await tx.storeConnection.updateMany({
        where: { ownerShop, sourceShop },
        data: { instantSync: true },
      });
      return null;
    });
  }
  await db.storeConnection.updateMany({
    where: { ownerShop, sourceShop },
    data: { instantSync: false },
  });
  await db.pendingProductSync.deleteMany({ where: { ownerShop, sourceShop } });
  return null;
}

async function drainPair(ownerShop, sourceShop, settledBefore) {
  const conn = await db.storeConnection.findFirst({
    where: { ownerShop, sourceShop, instantSync: true, authorized: true, codeVerified: true },
  });
  const usage = await getUsage(ownerShop);
  if (!conn || !planAllowsSchedule(usage.plan)) {
    await db.pendingProductSync.deleteMany({ where: { ownerShop, sourceShop } });
    return "dropped";
  }

  // Busy is fine: the rows wait for the next tick.
  if (await getActiveJob(ownerShop)) return "busy";

  const found = await db.pendingProductSync.findMany({
    where: { ownerShop, sourceShop, createdAt: { lt: settledBefore } },
    orderBy: { createdAt: "asc" },
    take: BATCH,
  });
  if (!found.length) return "none";

  const { allowed } = await filterAllowedTypes(ownerShop, ["products", "inventory"]);
  if (!allowed.includes("products")) return "none";

  const remaining = Math.max((usage.limits.products || 0) - (usage.usage.products || 0), 0);
  // Off the queue before the run starts: a run that fails fast puts its ids
  // back, and that requeue must not land before this delete removes it again.
  // Not started (busy, or an error) → the rows go back as they were.
  // The delete is also the claim: when both machines read the same rows, only
  // the rows this machine actually deleted are its to run (and to put back).
  const claimed = await db.$queryRaw`
    DELETE FROM "PendingProductSync" WHERE id = ANY(${found.map((r) => r.id)}::text[]) RETURNING id`;
  const claimedIds = new Set(claimed.map((r) => r.id));
  const rows = found.filter((r) => claimedIds.has(r.id));
  if (!rows.length) return "none";
  const putBack = () =>
    db.pendingProductSync
      .createMany({
        data: rows.map((r) => ({ ownerShop, sourceShop, productId: r.productId, createdAt: r.createdAt })),
        skipDuplicates: true,
      })
      .catch((e) => console.error("[instant-sync] put back failed:", e?.message || e));
  let jobId;
  try {
    jobId = await startMigrationJob({
      shop: ownerShop,
      sourceShop,
      mode: "sync",
      types: ["products"],
      limits: { products: remaining },
      productFilter: { ids: rows.map((r) => r.productId) },
      // a product new to this store gets its stock levels too (plan permitting)
      options: { stockForNewProducts: allowed.includes("inventory") },
      // a failed run puts its ids back on the queue (jobs.server.js)
      instantSync: true,
    });
  } catch (err) {
    await putBack();
    throw err;
  }
  if (!jobId) {
    await putBack();
    return "busy";
  }
  return "started";
}

// Loops already on (switched on before loops were refused, or by a path that
// skipped the check) are looked for at boot and then hourly, and logged so
// they can be looked into. Merchants' settings are not changed here.
const LOOP_CHECK_MS = 60 * 60 * 1000;
let lastLoopCheck = 0;
async function warnExistingLoops() {
  if (Date.now() - lastLoopCheck < LOOP_CHECK_MS) return;
  lastLoopCheck = Date.now();
  const edges = await db.storeConnection.findMany({
    where: { instantSync: true },
    select: { ownerShop: true, sourceShop: true },
  });
  for (const loop of instantSyncLoops(edges)) {
    console.warn(`[instant-sync] loop of instant sync pairings: ${loop.join(" → ")} — changes may be copied around it; ask a store owner to turn one off`);
  }
}

export async function runDueInstantSyncs() {
  await warnExistingLoops().catch((err) => console.error("[instant-sync] loop check failed:", err));
  const settledBefore = new Date(Date.now() - SETTLE_MS);
  const pairs = await db.pendingProductSync.findMany({
    where: { createdAt: { lt: settledBefore } },
    distinct: ["ownerShop", "sourceShop"],
    select: { ownerShop: true, sourceShop: true },
  });
  const results = [];
  for (const { ownerShop, sourceShop } of pairs) {
    // one broken pair must not starve the others every tick
    try {
      const outcome = await drainPair(ownerShop, sourceShop, settledBefore);
      results.push({ shop: ownerShop, outcome });
    } catch (err) {
      console.error("[instant-sync] pair failed:", ownerShop, sourceShop, err?.message || err);
      results.push({ shop: ownerShop, outcome: "error" });
    }
  }
  return results;
}
