import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chargeName } from "../app/lib/migration-quote.js";
import { isLatePayCandidate, latePaidCents, LATE_PAY_WINDOW_MS } from "../app/lib/late-quote-payment.js";

const now = Date.parse("2026-12-21T12:00:00Z");
const q = { id: "cq123456789", status: "cancelled", purchaseId: "gid://shopify/AppPurchaseOneTime/1", closedAt: new Date(now - 3600e3), amountCents: 14900 };

test("closed quotes with an offered charge are checked for a late payment, for a while", () => {
  assert.equal(isLatePayCandidate(q, now), true);
  assert.equal(isLatePayCandidate({ ...q, status: "declined" }, now), true);
  assert.equal(isLatePayCandidate({ ...q, status: "quoted" }, now), false);
  assert.equal(isLatePayCandidate({ ...q, status: "paid" }, now), false);
  assert.equal(isLatePayCandidate({ ...q, purchaseId: null }, now), false);
  assert.equal(isLatePayCandidate({ ...q, closedAt: null }, now), false);
  assert.equal(isLatePayCandidate({ ...q, closedAt: new Date(now - LATE_PAY_WINDOW_MS - 1) }, now), false);
});

test("only an ACTIVE USD charge named for the quote counts, at the amount taken", () => {
  const node = { status: "ACTIVE", name: chargeName(q.id), price: { amount: "120.5", currencyCode: "USD" } };
  assert.equal(latePaidCents(node, q), 12050);
  assert.equal(latePaidCents({ ...node, status: "PENDING" }, q), null);
  assert.equal(latePaidCents({ ...node, name: chargeName("other-quote") }, q), null);
  assert.equal(latePaidCents({ ...node, price: { amount: "120", currencyCode: "EUR" } }, q), null);
  assert.equal(latePaidCents(null, q), null);
});

test("the quote card's loader also checks closed quotes for a late payment", () => {
  const route = fs.readFileSync(new URL("../app/routes/app.migration-quote.jsx", import.meta.url), "utf8");
  assert.match(route, /verifyLatePayment\(/);
  const server = fs.readFileSync(new URL("../app/migration-quote.server.js", import.meta.url), "utf8");
  assert.match(server, /export async function verifyLatePayment/);
});
