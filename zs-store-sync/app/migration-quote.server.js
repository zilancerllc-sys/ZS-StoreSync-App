// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — one-time migration quotes
//
//  A store asks the team to do a full migration for it; the owner sets a price
//  on the owner dashboard; the store pays it through a Shopify one-time charge
//  (appPurchaseOneTimeCreate) and the team is told. Rules (statuses, price
//  limits, what a returned charge must look like) are in lib/migration-quote.js.
//
//  Every merchant-side function takes the shop from the authenticated session
//  and scopes each query by it: a store can only see, pay or decline its own
//  quote. The owner-side functions read across shops; callers MUST have passed
//  requireOwnerShop() first (lib/owner.server.js).
// ═════════════════════════════════════════════════════════════════════════════
import db from "./db.server";
import { sendEmail, esc } from "./notify.server";
import { logAppEvent } from "./lib/app-events.server";
import { chargeIsTest } from "./lib/billing-store.server.js";
import {
  OPEN_STATUSES,
  QUOTE_DATA_TYPES,
  MESSAGE_MAX,
  canTransition,
  chargeName,
  centsToAmount,
  formatUsd,
  parsePrice,
  purchaseGid,
  purchasePaysQuote,
  validateRequest,
} from "./lib/migration-quote.js";
import { LATE_PAY_STATUSES, LATE_PAY_WINDOW_MS, isLatePayCandidate, latePaidCents } from "./lib/late-quote-payment.js";

const TEAM_TO = process.env.FEEDBACK_TO || "contact@zilancer.com";
const APP_HANDLE = "zs-storesync";

// At most this many requests per store in a day (request, withdraw, request
// again...), so the form can't flood the team inbox.
const REQUESTS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const TYPE_NAME = Object.fromEntries(QUOTE_DATA_TYPES);

// What the merchant's card shows. Never the purchase id or other internals.
function forMerchant(q) {
  if (!q) return null;
  return {
    id: q.id,
    status: q.status,
    note: q.note,
    dataTypes: q.dataTypes ? q.dataTypes.split(",").filter(Boolean) : [],
    sourceStore: q.sourceStore,
    amount: q.amountCents != null ? formatUsd(q.amountCents) : null,
    message: q.ownerMessage || "",
    createdAt: q.createdAt.toISOString(),
    quotedAt: q.quotedAt ? q.quotedAt.toISOString() : null,
    paidAt: q.paidAt ? q.paidAt.toISOString() : null,
  };
}

// The quote the card is about: the open one, else the latest (paid / declined
// / cancelled, so the merchant sees what happened to it).
async function currentQuote(shop) {
  const open = await db.migrationQuote.findFirst({
    where: { shop, status: { in: OPEN_STATUSES } },
    orderBy: { createdAt: "desc" },
  });
  if (open) return open;
  return db.migrationQuote.findFirst({ where: { shop }, orderBy: { createdAt: "desc" } });
}

export async function loadMerchantQuote(shop) {
  return forMerchant(await currentQuote(shop));
}

function teamMail({ shop, subject, heading, intro, rows, note, replyTo }) {
  const html = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#3a3128;">
      <h2 style="margin:0 0 10px;">${esc(heading)}</h2>
      <p style="margin:0 0 14px;">${esc(intro)}</p>
      <table style="border-collapse:collapse;font-size:14px;">${rows
        .map(([k, v]) => `<tr><td style="padding:3px 12px 3px 0;color:#8a7d70;">${esc(k)}</td><td style="padding:3px 0;"><strong>${esc(v)}</strong></td></tr>`)
        .join("")}</table>
      ${note ? `<div style="margin-top:14px;border-left:3px solid #a98b76;padding:6px 0 6px 14px;white-space:pre-wrap;">${esc(note)}</div>` : ""}
    </div>`;
  return sendEmail({ to: TEAM_TO, replyTo: replyTo || TEAM_TO, subject, html, type: "team", shop }).catch(() => false);
}

async function contactEmail(shop) {
  const c = await db.merchantContact.findUnique({ where: { shop }, select: { email: true } }).catch(() => null);
  return c?.email || null;
}

// ── Merchant: ask for a quote ────────────────────────────────────────────────
export async function requestQuote({ shop, note, dataTypes, sourceStore }) {
  const v = validateRequest({ note, dataTypes, sourceStore });
  if (!v.ok) return { ok: false, error: v.error };

  const open = await db.migrationQuote.count({ where: { shop, status: { in: OPEN_STATUSES } } });
  if (open) return { ok: false, error: "You already have an open quote request." };
  const recent = await db.migrationQuote.count({ where: { shop, createdAt: { gt: new Date(Date.now() - DAY_MS) } } });
  if (recent >= REQUESTS_PER_DAY) return { ok: false, error: "You've sent several requests today. Please try again tomorrow." };

  let quote;
  try {
    quote = await db.migrationQuote.create({
      data: { shop, note: v.note, dataTypes: v.dataTypes.join(","), sourceStore: v.sourceStore },
    });
  } catch (err) {
    // P2002: the partial unique index refused a second open quote (double submit).
    if (err?.code === "P2002") return { ok: false, error: "You already have an open quote request." };
    throw err;
  }

  const email = await contactEmail(shop);
  await teamMail({
    shop,
    subject: `ZS Store Sync & Backup: migration quote requested by ${shop}`,
    heading: "One-time migration quote requested",
    intro: "A store asked for a quote for a full one-time migration. Set a price on the owner dashboard (Migration quotes).",
    rows: [
      ["Store", shop],
      ["Email on file", email || "none"],
      ["Copy", v.dataTypes.map((id) => TYPE_NAME[id] || id).join(", ") || "see note"],
      ["Other store", v.sourceStore || "not given"],
      ["Quote id", quote.id],
    ],
    note: v.note,
    replyTo: email,
  });
  logAppEvent(shop, "quote", "requested");
  return { ok: true, quote: forMerchant(quote) };
}

// Moves the store's own quote from one of `from` to `to`. The where clause
// carries the shop and the expected status, so another store's quote id or a
// stale page can never change anything.
async function moveOwn(shop, id, from, to, data = {}) {
  const allowed = from.filter((s) => canTransition(s, to));
  if (!id || !allowed.length) return false;
  const r = await db.migrationQuote.updateMany({
    where: { id: String(id), shop, status: { in: allowed } },
    data: { status: to, ...data },
  });
  return r.count === 1;
}

// ── Merchant: withdraw a request, or decline a price ─────────────────────────
export async function cancelQuote({ shop, id }) {
  const ok = await moveOwn(shop, id, ["requested"], "cancelled", { closedAt: new Date() });
  if (ok) logAppEvent(shop, "quote", "cancelled");
  return ok ? { ok: true } : { ok: false, error: "This request can no longer be withdrawn." };
}

export async function declineQuote({ shop, id }) {
  const q = await db.migrationQuote.findFirst({ where: { id: String(id || ""), shop } });
  const ok = await moveOwn(shop, id, ["quoted"], "declined", { closedAt: new Date() });
  if (!ok) return { ok: false, error: "This quote can no longer be declined." };
  logAppEvent(shop, "quote", "declined");
  await teamMail({
    shop,
    subject: `ZS Store Sync & Backup: migration quote declined by ${shop}`,
    heading: "Migration quote declined",
    intro: "The store declined the one-time migration quote.",
    rows: [["Store", shop], ["Price", q?.amountCents != null ? formatUsd(q.amountCents) : "?"], ["Quote id", String(id)]],
  });
  return { ok: true };
}

// ── Merchant: accept & pay ───────────────────────────────────────────────────
const M_PURCHASE = `#graphql
  mutation QuotePurchase($name: String!, $price: MoneyInput!, $returnUrl: URL!, $test: Boolean) {
    appPurchaseOneTimeCreate(name: $name, price: $price, returnUrl: $returnUrl, test: $test) {
      appPurchaseOneTime { id }
      confirmationUrl
      userErrors { field message }
    }
  }`;

// Creates the Shopify one-time charge for the store's quoted price and returns
// the page where the merchant approves it.
export async function startPayment({ shop, admin, id }) {
  const q = await db.migrationQuote.findFirst({ where: { id: String(id || ""), shop, status: "quoted" } });
  if (!q || q.amountCents == null) return { ok: false, error: "This quote can no longer be paid." };

  const test = await chargeIsTest(admin);
  const storeName = shop.replace(".myshopify.com", "");
  // Shopify adds charge_id to this URL; the card verifies it on the way back.
  const returnUrl = `https://admin.shopify.com/store/${storeName}/apps/${APP_HANDLE}/app/plan?migration_quote=${encodeURIComponent(q.id)}`;
  let out;
  try {
    const res = await admin.graphql(M_PURCHASE, {
      variables: {
        name: chargeName(q.id),
        price: { amount: centsToAmount(q.amountCents), currencyCode: "USD" },
        returnUrl,
        test,
      },
    });
    out = (await res.json())?.data?.appPurchaseOneTimeCreate;
  } catch (err) {
    console.error("[quote] purchase create failed:", err?.message || err);
    return { ok: false, error: "Shopify couldn't start the payment. Please try again." };
  }
  if (!out?.confirmationUrl || out.userErrors?.length) {
    console.error("[quote] purchase userErrors:", JSON.stringify(out?.userErrors || []));
    return { ok: false, error: "Shopify couldn't start the payment. Please try again." };
  }
  // Only while still quoted: a price changed in between leaves the row alone.
  await db.migrationQuote.updateMany({
    where: { id: q.id, shop, status: "quoted", amountCents: q.amountCents },
    data: { purchaseId: out.appPurchaseOneTime?.id || null, testCharge: test },
  });
  return { ok: true, confirmationUrl: out.confirmationUrl };
}

const Q_PURCHASE = `#graphql
  query QuotePurchaseStatus($id: ID!) {
    node(id: $id) {
      ... on AppPurchaseOneTime { id name status test price { amount currencyCode } }
    }
  }`;

// On the way back from Shopify (and on every later load while the quote is
// quoted): ask Shopify for the charge and mark the quote paid only when it is
// ACTIVE, named for this quote and for the quoted amount. Candidates are the
// charge_id Shopify appended and the last charge we created for the quote.
// The query runs with this store's own token, so another store's charge is
// never visible; the name check ties it to this exact quote.
export async function verifyPayment({ shop, admin, chargeId }) {
  const q = await db.migrationQuote.findFirst({
    where: { shop, status: "quoted" },
    orderBy: { createdAt: "desc" },
  });
  if (!q) return false;
  const ids = [...new Set([purchaseGid(chargeId), q.purchaseId].filter(Boolean))];
  for (const gid of ids) {
    let node = null;
    try {
      const res = await admin.graphql(Q_PURCHASE, { variables: { id: gid } });
      node = (await res.json())?.data?.node || null;
    } catch (err) {
      console.error("[quote] purchase check failed:", err?.message || err);
      continue;
    }
    const paidOther = paidOtherAmount(node, q);
    if (!purchasePaysQuote(node, q) && paidOther == null) continue;
    // A test charge only counts when we asked for one (dev store/BILLING_TEST).
    if (node.test && !q.testCharge) continue;
    if (paidOther != null) return recordMismatchedPayment({ shop, q, gid, node, paidCents: paidOther });
    const r = await db.migrationQuote.updateMany({
      where: { id: q.id, shop, status: "quoted", amountCents: q.amountCents },
      data: { status: "paid", paidAt: new Date(), purchaseId: gid, testCharge: !!node.test },
    });
    if (r.count !== 1) return false;
    logAppEvent(shop, "quote", "paid");
    const email = await contactEmail(shop);
    await teamMail({
      shop,
      subject: `ZS Store Sync & Backup: migration quote PAID by ${shop}${node.test ? " (test charge)" : ""}`,
      heading: `Migration quote paid${node.test ? " (test charge, no money)" : ""}`,
      intro: "The store paid the one-time migration quote through Shopify. Start the migration and email the store.",
      rows: [
        ["Store", shop],
        ["Email on file", email || "none"],
        ["Paid", formatUsd(q.amountCents)],
        ["Shopify charge", gid],
        ["Copy", (q.dataTypes || "").split(",").filter(Boolean).map((t) => TYPE_NAME[t] || t).join(", ") || "see note"],
        ["Other store", q.sourceStore || "not given"],
        ["Quote id", q.id],
      ],
      note: q.note,
      replyTo: email,
    });
    return true;
  }
  return false;
}

// An approved (ACTIVE) charge for this quote, in USD, for a different amount
// than the quote now shows: the price was changed after the merchant opened
// the old charge. The money is taken all the same, so it must not be ignored.
// → the cents actually paid, or null.
function paidOtherAmount(node, q) {
  if (!node || !q || node.status !== "ACTIVE" || node.name !== chargeName(q.id)) return null;
  const cur = node.price?.currencyCode;
  if (cur && cur !== "USD") return null;
  const n = Number(node.price?.amount);
  if (!Number.isFinite(n)) return null;
  const cents = Math.round(n * 100);
  return cents !== q.amountCents ? cents : null;
}

// Marks the quote paid for the amount Shopify actually charged and tells the
// team about the difference, so they can settle it with the store.
async function recordMismatchedPayment({ shop, q, gid, node, paidCents }) {
  const r = await db.migrationQuote.updateMany({
    where: { id: q.id, shop, status: "quoted", amountCents: q.amountCents },
    data: { status: "paid", paidAt: new Date(), purchaseId: gid, testCharge: !!node.test, amountCents: paidCents },
  });
  if (r.count !== 1) return false;
  logAppEvent(shop, "quote", "paid");
  const email = await contactEmail(shop);
  await teamMail({
    shop,
    subject: `ZS Store Sync & Backup: migration quote PAID by ${shop} — AMOUNT DIFFERS from the quote${node.test ? " (test charge)" : ""}`,
    heading: `Migration quote paid for a different amount${node.test ? " (test charge, no money)" : ""}`,
    intro: "The store approved a Shopify charge made for an earlier price of this quote. The quote is marked paid for the amount charged. Settle the difference with the store (refund or a new quote), then start the migration.",
    rows: [
      ["Store", shop],
      ["Email on file", email || "none"],
      ["Charged", formatUsd(paidCents)],
      ["Quoted price", formatUsd(q.amountCents)],
      ["Shopify charge", gid],
      ["Copy", (q.dataTypes || "").split(",").filter(Boolean).map((t) => TYPE_NAME[t] || t).join(", ") || "see note"],
      ["Other store", q.sourceStore || "not given"],
      ["Quote id", q.id],
    ],
    note: q.note,
    replyTo: email,
  });
  return true;
}

// A quote closed (owner cancelled it, or it was declined in another tab) while
// the merchant was on Shopify's approval page: if the merchant approved the
// charge offered for it after all, the money is taken. Record it as paid for
// the amount charged and tell the team, so it is never lost. Checks the
// store's recently closed quotes that had a charge offered (see
// lib/late-quote-payment.js); same token and name checks as verifyPayment.
// → true when a payment was recorded.
export async function verifyLatePayment({ shop, admin, chargeId }) {
  const rows = await db.migrationQuote.findMany({
    where: {
      shop,
      status: { in: LATE_PAY_STATUSES },
      purchaseId: { not: null },
      closedAt: { gt: new Date(Date.now() - LATE_PAY_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  const returned = purchaseGid(chargeId);
  const nodeCache = new Map();
  for (const q of rows) {
    if (!isLatePayCandidate(q)) continue;
    for (const gid of [...new Set([returned, q.purchaseId].filter(Boolean))]) {
      let node = nodeCache.get(gid);
      if (node === undefined) {
        try {
          const res = await admin.graphql(Q_PURCHASE, { variables: { id: gid } });
          node = (await res.json())?.data?.node || null;
        } catch (err) {
          console.error("[quote] late purchase check failed:", err?.message || err);
          node = null;
        }
        nodeCache.set(gid, node);
      }
      const paidCents = latePaidCents(node, q);
      if (paidCents == null) continue;
      if (node.test && !q.testCharge) continue;
      const r = await db.migrationQuote.updateMany({
        where: { id: q.id, shop, status: q.status },
        data: { status: "paid", paidAt: new Date(), purchaseId: gid, testCharge: !!node.test, amountCents: paidCents },
      });
      if (r.count !== 1) return false;
      logAppEvent(shop, "quote", "paid");
      const email = await contactEmail(shop);
      await teamMail({
        shop,
        subject: `ZS Store Sync & Backup: migration quote PAID by ${shop} AFTER it was ${q.status}${node.test ? " (test charge)" : ""}`,
        heading: `Migration quote paid after it was closed${node.test ? " (test charge, no money)" : ""}`,
        intro: `The store approved the Shopify charge of a quote that had been ${q.status}. The money is taken, so the quote is now marked paid for the amount charged. Start the migration, or refund the store.`,
        rows: [
          ["Store", shop],
          ["Email on file", email || "none"],
          ["Charged", formatUsd(paidCents)],
          ["Quoted price", q.amountCents != null ? formatUsd(q.amountCents) : "?"],
          ["Shopify charge", gid],
          ["Copy", (q.dataTypes || "").split(",").filter(Boolean).map((t) => TYPE_NAME[t] || t).join(", ") || "see note"],
          ["Other store", q.sourceStore || "not given"],
          ["Quote id", q.id],
        ],
        note: q.note,
        replyTo: email,
      });
      return true;
    }
  }
  return false;
}

// ── Owner dashboard (callers MUST have passed requireOwnerShop) ──────────────
export async function listQuotesForOwner() {
  const rows = await db.migrationQuote.findMany({ orderBy: { createdAt: "desc" }, take: 100 });
  return rows.map((q) => ({
    id: q.id,
    shop: q.shop,
    status: q.status,
    note: q.note,
    dataTypes: q.dataTypes ? q.dataTypes.split(",").filter(Boolean).map((t) => TYPE_NAME[t] || t) : [],
    sourceStore: q.sourceStore,
    amount: q.amountCents != null ? centsToAmount(q.amountCents) : "",
    message: q.ownerMessage || "",
    testCharge: q.testCharge,
    createdAt: q.createdAt.toISOString(),
    quotedAt: q.quotedAt ? q.quotedAt.toISOString() : null,
    paidAt: q.paidAt ? q.paidAt.toISOString() : null,
  }));
}

export async function setQuotePrice({ id, price, message }) {
  const p = parsePrice(price);
  if (!p.ok) return { ok: false, error: p.error };
  const msg = String(message || "").trim().slice(0, MESSAGE_MAX) || null;
  const from = ["requested", "quoted"].filter((s) => canTransition(s, "quoted"));
  // The charge already offered (purchaseId / testCharge) is kept, also when
  // the price changes: if the store approves that charge after all, the money
  // is taken, and verifyPayment must still find it (as paid for another
  // amount, which the team is told about). A new charge replaces it anyway.
  const r = await db.migrationQuote.updateMany({
    where: { id: String(id || ""), status: { in: from } },
    data: { status: "quoted", amountCents: p.cents, ownerMessage: msg, quotedAt: new Date() },
  });
  if (r.count !== 1) return { ok: false, error: "This quote is no longer open." };
  return { ok: true, message: `Quote set to ${formatUsd(p.cents)}.` };
}

export async function ownerCancelQuote({ id }) {
  const r = await db.migrationQuote.updateMany({
    where: { id: String(id || ""), status: { in: OPEN_STATUSES } },
    data: { status: "cancelled", closedAt: new Date() },
  });
  return r.count === 1 ? { ok: true, message: "Quote cancelled." } : { ok: false, error: "This quote is no longer open." };
}

// ── Uninstall: an open quote can't be paid any more ──────────────────────────
export function cancelOpenQuotesOp(shop) {
  return db.migrationQuote.updateMany({
    where: { shop, status: { in: OPEN_STATUSES } },
    data: { status: "cancelled", closedAt: new Date() },
  });
}
