import { authenticateWebhook } from "../lib/webhook-auth.server";
import { recordDeletion } from "../store-backup.server";

// products/delete: marks the product deleted in the store's backup, and emails
// the owner when many vanish within a few minutes (store-backup.server.js).
export const action = async ({ request }) => {
  const { shop, payload } = await authenticateWebhook(request);
  recordDeletion(shop, payload?.id).catch((err) => console.error("[store-backup] delete webhook:", err?.message || err));
  return new Response();
};
