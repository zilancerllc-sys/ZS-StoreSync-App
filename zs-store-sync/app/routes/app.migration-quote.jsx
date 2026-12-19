// app/routes/app.migration-quote.jsx
// Resource route behind components/MigrationQuoteCard.jsx (no page of its own).
// Loader: the store's current quote; with ?charge_id=... (Shopify's return from
// the payment page) or a quote awaiting payment, it first asks Shopify whether
// the charge is paid. Action: request / cancel / decline / accept.
// Everything is scoped to the authenticated session's shop.
import { authenticate } from "../shopify.server";
import { networkSafeAction } from "../network-safe.js";
import {
  cancelQuote,
  declineQuote,
  loadMerchantQuote,
  requestQuote,
  startPayment,
  verifyPayment,
} from "../migration-quote.server";

export const loader = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);
  let quote = await loadMerchantQuote(shop);
  let justPaid = false;
  if (quote?.status === "quoted") {
    justPaid = await verifyPayment({ shop, admin, chargeId: url.searchParams.get("charge_id") });
    if (justPaid) quote = await loadMerchantQuote(shop);
  }
  return { quote, justPaid };
};

// A dropped connection shows an inline error on the card, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  const id = String(form.get("id") || "");

  if (intent === "request") {
    return requestQuote({
      shop,
      note: form.get("note") || "",
      dataTypes: form.getAll("types").map(String),
      sourceStore: form.get("sourceStore") || "",
    });
  }
  if (intent === "cancel") return cancelQuote({ shop, id });
  if (intent === "decline") return declineQuote({ shop, id });
  if (intent === "accept") return startPayment({ shop, admin, id });
  return { ok: false, error: "Unknown action." };
};
