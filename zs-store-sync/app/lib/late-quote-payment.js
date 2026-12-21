// app/lib/late-quote-payment.js
// A quote closed (cancelled by the owner, declined in another tab) while the
// merchant was on Shopify's approval page: Shopify still takes the money when
// the merchant approves the charge offered before. These rules decide which
// closed quotes are still checked for such a payment, and what counts as one.
// Pure, so the server and the tests share them.
import { chargeName } from "./migration-quote.js";

export const LATE_PAY_STATUSES = ["cancelled", "declined"];

// A charge left pending is checked for this long after the quote closed.
export const LATE_PAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// Is this closed quote one whose offered charge may still be approved?
export function isLatePayCandidate(q, now = Date.now()) {
  if (!q || !q.purchaseId || !LATE_PAY_STATUSES.includes(q.status)) return false;
  const closed = q.closedAt ? new Date(q.closedAt).getTime() : NaN;
  return Number.isFinite(closed) && now - closed <= LATE_PAY_WINDOW_MS;
}

// An approved (ACTIVE) USD charge named for this quote → the cents taken, or
// null. Any amount counts: the money is taken, whatever the quote shows now.
export function latePaidCents(node, q) {
  if (!node || !q || node.status !== "ACTIVE" || node.name !== chargeName(q.id)) return null;
  const cur = node.price?.currencyCode;
  if (cur && cur !== "USD") return null;
  const n = Number(node.price?.amount);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
