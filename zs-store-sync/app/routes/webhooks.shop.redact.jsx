import { authenticateWebhook } from "../lib/webhook-auth.server";
import { redactShop } from "../lib/redact-shop.server.js";

// GDPR — shop/redact
// Sent 48h after a store uninstalls the app. Remove everything we hold for the
// shop. HMAC is verified via authenticate.webhook before we touch the database.
// It comes even when the store has installed the app again since: its pairings,
// backups and paid plan are in use then. A store that left has no session any
// more (app/uninstalled deletes it).
export const action = async ({ request }) => {
  const { shop, topic } = await authenticateWebhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);
  const done = await redactShop(shop);
  if (done === "installed") console.warn(`[shop/redact] ${shop} has the app installed again, nothing deleted`);
  if (done === "waiting") console.warn(`[shop/redact] couldn't tell whether ${shop} has the app installed; asked again every hour, deleted within a day`);
  return new Response();
};
