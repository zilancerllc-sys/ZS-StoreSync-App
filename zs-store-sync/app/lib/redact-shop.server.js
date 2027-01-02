// app/lib/redact-shop.server.js
// GDPR shop/redact: deletes everything held for a store, now or, when Shopify
// gives no clear answer whether the store has the app installed again, within
// about a day.
import db from "../db.server";
import { deleteAllBackups } from "../store-backup.server";
import { installState } from "./install-check.server.js";

const HOUR = 60 * 60 * 1000;
// Shopify stops sending a webhook again after a few hours, so the wait is
// kept here (PendingRedact) and ends by itself.
const UNCLEAR_MAX_MS = 24 * HOUR;

export async function purgeShop(shop) {
  // Purge all shop-scoped records we persist.
  await db.session.deleteMany({ where: { shop } });
  await db.storeConnection.deleteMany({ where: { ownerShop: shop } });
  await db.storeConnection.deleteMany({ where: { sourceShop: shop } });
  // schedules hold a merchant-supplied notification email
  await db.syncSchedule.deleteMany({
    where: { OR: [{ ownerShop: shop }, { sourceShop: shop }] },
  });
  await db.migrationJob.deleteMany({ where: { shop } });
  await db.jobCreatedItem.deleteMany({ where: { shop } });
  await db.pendingProductSync.deleteMany({
    where: { OR: [{ ownerShop: shop }, { sourceShop: shop }] },
  });
  await db.syncBackup.deleteMany({ where: { shop } });
  await db.productLink.deleteMany({ where: { OR: [{ shop }, { sourceShop: shop }] } });
  await db.mediaLink.deleteMany({ where: { OR: [{ shop }, { sourceShop: shop }] } });
  await db.liveInventorySync.deleteMany({
    where: { OR: [{ ownerShop: shop }, { sourceShop: shop }] },
  });
  await db.pendingInventorySync.deleteMany({
    where: { OR: [{ ownerShop: shop }, { sourceShop: shop }] },
  });
  await db.inFlightInventorySync.deleteMany({
    where: { OR: [{ ownerShop: shop }, { sourceShop: shop }] },
  });
  await db.subscription.deleteMany({ where: { shop } });
  // The pairing code and any submitted feedback are shop data too — these were
  // previously left behind after a redact.
  await db.shopSecret.deleteMany({ where: { shop } });
  await db.feedback.deleteMany({ where: { shop } });
  // Holds the merchant's email address, so it goes with everything else.
  await db.merchantContact.deleteMany({ where: { shop } });
  // Store name/plan and the install/uninstall history are about the shop too.
  await db.storeMeta.deleteMany({ where: { shop } });
  await db.appEvent.deleteMany({ where: { shop } });
  // Migration quote requests hold the merchant's notes and the other store's address.
  await db.migrationQuote.deleteMany({ where: { shop } });

  // Jobs where this shop was the SOURCE belong to a different merchant, so the
  // rows stay (that merchant's own migration history). Their logs, however,
  // describe data read out of the redacted shop, so drop the log detail and
  // keep only the counts.
  await db.migrationJob.updateMany({
    where: { sourceShop: shop },
    data: { logJson: null },
  });
  // The early log lines kept in chunks (lib/log-chunks.js) describe the same
  // data, and these jobs aren't deleted, so the cascade never reaches them.
  await db.jobLogChunk.deleteMany({ where: { job: { sourceShop: shop } } });

  // Product backups (R2 copies and their index) last and without waiting: a
  // big store has many thousands of objects, and Shopify wants a quick 200.
  deleteAllBackups(shop).catch((err) => console.error("[shop/redact] backup purge failed:", shop, err?.message || err));
  await db.pendingRedact.deleteMany({ where: { shop } });
}

// → "installed" (nothing deleted) | "deleted" | "waiting"
export async function redactShop(shop, now = new Date()) {
  const state = await installState(shop);
  if (state === "installed") {
    await db.pendingRedact.deleteMany({ where: { shop } });
    return "installed";
  }
  if (state === "unknown") {
    const row = await db.pendingRedact.upsert({ where: { shop }, create: { shop, firstUnclearAt: now }, update: {} });
    if (now - new Date(row.firstUnclearAt) < UNCLEAR_MAX_MS) return "waiting";
  }
  await purgeShop(shop);
  return "deleted";
}

// The ones still waiting, asked again once an hour, from the ticker.
let lastRun = 0;
export async function runPendingRedacts(now = new Date()) {
  if (now - lastRun < HOUR) return [];
  lastRun = +now;
  const out = [];
  for (const { shop } of await db.pendingRedact.findMany({ orderBy: { firstUnclearAt: "asc" }, take: 50 })) {
    try {
      out.push(`${shop}: ${await redactShop(shop, now)}`);
    } catch (err) {
      console.error("[shop/redact]", shop, err?.message || err);
    }
  }
  return out;
}
