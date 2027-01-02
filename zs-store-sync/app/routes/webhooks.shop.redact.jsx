import { authenticateWebhook } from "../lib/webhook-auth.server";
import db from "../db.server";
import { deleteAllBackups } from "../store-backup.server";
import { installState } from "../lib/install-check.server.js";

// GDPR — shop/redact
// Sent 48h after a store uninstalls the app. Remove everything we hold for the
// shop. HMAC is verified via authenticate.webhook before we touch the database.
export const action = async ({ request }) => {
  const { shop, topic } = await authenticateWebhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);

  // Sent 48 hours after an uninstall, even when the store has installed the
  // app again since: its pairings, backups and paid plan are in use then.
  // A store that left has no session any more (app/uninstalled deletes it).
  const state = await installState(shop);
  if (state === "installed") {
    console.warn(`[shop/redact] ${shop} has the app installed again, nothing deleted`);
    return new Response();
  }
  if (state === "unknown") {
    console.warn(`[shop/redact] couldn't tell whether ${shop} has the app installed; asking Shopify to send this again`);
    return new Response(null, { status: 503 });
  }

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

  return new Response();
};
