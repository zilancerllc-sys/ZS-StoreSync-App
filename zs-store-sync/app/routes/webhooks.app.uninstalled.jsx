import { unauthenticated } from "../shopify.server";
import { authenticateWebhook } from "../lib/webhook-auth.server";
import { Q_CURRENT_INSTALLATION, isStillInstalled } from "../lib/uninstall-guard.js";
import db from "../db.server";
import { setPlan } from "../credits.server";
import { onAppUninstalled } from "../lifecycle.server";
import { syncAffiliateAfterUninstall } from "../lib/affiliate.server";
import { revokeAllPullingStores } from "../connection.server";
import { ownerUninstallOps } from "../lib/uninstall-ops.js";
import { cancelOpenQuotesOp } from "../migration-quote.server";

// Can the shop's stored offline token still read its app installation? After
// a real uninstall the token is revoked (or no session is left), so this is
// false; it is true only when the store has installed the app again. Any
// error or a slow answer counts as "not installed" (today's behaviour).
async function installedAgain(shop) {
  try {
    const hasSession = await db.session.findFirst({
      where: { shop, isOnline: false },
      select: { id: true },
    });
    if (!hasSession) return false;
    const check = (async () => {
      const { admin } = await unauthenticated.admin(shop);
      const res = await admin.graphql(Q_CURRENT_INSTALLATION);
      return isStillInstalled(await res.json());
    })();
    const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 8000));
    return await Promise.race([check.catch(() => false), timeout]);
  } catch {
    return false;
  }
}

export const action = async ({ request }) => {
  const { shop, topic } = await authenticateWebhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  // A delivery that failed part-way is retried by Shopify for hours. If the
  // merchant reinstalled meanwhile, the cleanup below would delete the new
  // session, drop a freshly bought plan to Free and revoke new pairings.
  if (await installedAgain(shop)) {
    console.warn(`[uninstall] ${shop} is installed again, stale ${topic} skipped`);
    return new Response();
  }

  // Uninstalling cancels the subscription — stop any affiliate commission.
  void syncAffiliateAfterUninstall(shop);

  // Webhook requests can trigger multiple times and after an app has already been uninstalled.
  // If this webhook already ran, the session may have been deleted previously.
  // No session comes back when its token could not be refreshed, but the
  // stored rows still have to go.
  await db.session.deleteMany({ where: { shop } });

  // Shopify cancels subscriptions on uninstall — drop the plan now so a
  // reinstall never resumes a paid plan without an active subscription.
  await setPlan(shop, "free", null);

  // Stop the welcome/feedback/update sequence for a store that has left.
  await onAppUninstalled(shop);

  // Other stores can no longer pull from this shop until it re-authorizes.
  await db.storeConnection.updateMany({
    where: { sourceShop: shop },
    data: { authorized: false },
  });

  // ...and the code they paired with dies with the install. `authorized` alone
  // flipped back on at reinstall, so every old pairing came back without
  // anyone entering a code again. This also drops their schedules and queued
  // instant syncs, and forgets the code so a reinstall gets a fresh one.
  await revokeAllPullingStores(shop);

  // Turn off this store's own schedules, instant sync and live stock sync now.
  // Left on, the next tick found the Free plan and emailed a "schedule paused"
  // notice to someone who had just uninstalled, and a reinstall showed live
  // stock sync as still on.
  await db.$transaction(ownerUninstallOps(db, shop));

  // An open migration quote can't be paid by a store that has left (Shopify
  // charges need an install); the row itself goes with shop/redact.
  await cancelOpenQuotesOp(shop).catch((e) => console.error("[quotes] uninstall cancel failed:", e?.message || e));

  return new Response();
};
