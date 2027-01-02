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
// A store that looks installed again but never once answers clearly: most
// likely the uninstall itself never reached us. Shopify allows 30 days.
const BACK_MAX_MS = 28 * 24 * HOUR;

// Resolves once the backup files are gone too. `onRows` runs before that, when
// the database part is done (the webhook answers then).
export async function purgeShop(shop, onRows = () => {}) {
  // Kept until everything is gone: when the backup files can't be deleted now,
  // the hourly pass does it all again.
  await db.pendingRedact.upsert({ where: { shop }, create: { shop }, update: {} });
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
    data: { logJson: null, resumeJson: null },
  });
  // The early log lines kept in chunks (lib/log-chunks.js) describe the same
  // data, and these jobs aren't deleted, so the cascade never reaches them.
  await db.jobLogChunk.deleteMany({ where: { job: { sourceShop: shop } } });
  await db.jobProgress.deleteMany({ where: { job: { sourceShop: shop } } });

  onRows();
  // Product backups (R2 copies and their index) last: a big store has many
  // thousands of objects, and Shopify wants a quick 200.
  await deleteAllBackups(shop);
  await db.pendingRedact.deleteMany({ where: { shop } });
}

// Shopify sends the redact 48 hours after an uninstall, whatever happened
// since. onAppInstalled clears uninstalledAt, so a session together with an
// empty one means: installed again. Then a store that doesn't answer, or one
// refused refresh, is no reason to delete anything.
async function cameBack(shop) {
  const [session, contact] = await Promise.all([
    db.session.findFirst({ where: { shop, isOnline: false }, select: { id: true } }),
    db.merchantContact.findUnique({ where: { shop }, select: { uninstalledAt: true } }),
  ]);
  return !!session && !!contact && !contact.uninstalledAt;
}

// → "installed" (nothing deleted) | "deleted" | "waiting"
// onPurge(promise): settles when the backup files are dealt with as well
export async function redactShop(shop, now = new Date(), onPurge = null) {
  const state = await installState(shop);
  if (state === "installed") {
    await db.pendingRedact.deleteMany({ where: { shop } });
    return "installed";
  }
  const back = await cameBack(shop);
  if (back || state === "unknown") {
    const row = await db.pendingRedact.upsert({ where: { shop }, create: { shop, firstUnclearAt: now }, update: {} });
    if (now - new Date(row.firstUnclearAt) < (back ? BACK_MAX_MS : UNCLEAR_MAX_MS)) return "waiting";
  }
  await new Promise((resolve, reject) => {
    const files = purgeShop(shop, resolve);
    files.catch(reject); // the rows weren't done; after that it is only logged
    const settled = files.catch((err) => console.error("[shop/redact] not everything deleted yet, tried again in an hour:", shop, err?.message || err));
    onPurge?.(settled);
  });
  return "deleted";
}

// The ones still waiting, asked again once an hour, from the ticker.
let lastRun = 0;
export async function runPendingRedacts(now = new Date()) {
  if (now - lastRun < HOUR) return [];
  lastRun = +now;
  const out = [];
  for (const { shop } of await db.pendingRedact.findMany({ orderBy: { firstUnclearAt: "asc" }, take: 500 })) {
    try {
      let files = null;
      out.push(`${shop}: ${await redactShop(shop, now, (p) => { files = p; })}`);
      await files; // one store at a time
    } catch (err) {
      console.error("[shop/redact]", shop, err?.message || err);
    }
  }
  return out;
}
