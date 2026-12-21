import { authenticateWebhook } from "../lib/webhook-auth.server";
import { recordDeletion } from "../store-backup.server";

// products/delete: marks the product deleted in the store's backup, and emails
// the owner when many vanish within a few minutes (store-backup.server.js).
// The database part is awaited: if it fails, a 500 makes Shopify send the
// webhook again (recording a deletion twice is harmless); the alert check
// runs in the background so the answer stays fast.
export const action = async ({ request }) => {
  const { shop, payload } = await authenticateWebhook(request);
  try {
    await recordDeletion(shop, payload?.id);
  } catch (err) {
    console.error("[store-backup] delete webhook:", err?.message || err);
    return new Response(null, { status: 500 });
  }
  return new Response();
};
