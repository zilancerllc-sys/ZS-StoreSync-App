// tests/migration-quote.test.mjs — one-time migration quote (owner 2026-12-19)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  canTransition,
  isOpenStatus,
  parsePrice,
  centsToAmount,
  formatUsd,
  cleanDataTypes,
  cleanStoreDomain,
  validateRequest,
  chargeName,
  purchaseGid,
  purchasePaysQuote,
  QUOTE_STATUSES,
  QUOTE_DATA_TYPES,
} from "../app/lib/migration-quote.js";

test("status flow: requested -> quoted -> paid | declined | cancelled", () => {
  assert.equal(canTransition("requested", "quoted"), true);
  assert.equal(canTransition("requested", "cancelled"), true);
  assert.equal(canTransition("quoted", "paid"), true);
  assert.equal(canTransition("quoted", "declined"), true);
  assert.equal(canTransition("quoted", "cancelled"), true);
  assert.equal(canTransition("quoted", "quoted"), true, "owner may change the price");
  // no paying or declining before a price exists
  assert.equal(canTransition("requested", "paid"), false);
  assert.equal(canTransition("requested", "declined"), false);
  // final states stay final
  for (const end of ["paid", "declined", "cancelled"]) {
    for (const to of QUOTE_STATUSES) assert.equal(canTransition(end, to), false, `${end} -> ${to}`);
  }
  assert.equal(canTransition("nonsense", "paid"), false);
  assert.equal(isOpenStatus("requested"), true);
  assert.equal(isOpenStatus("quoted"), true);
  assert.equal(isOpenStatus("paid"), false);
  assert.equal(isOpenStatus("declined"), false);
  assert.equal(isOpenStatus("cancelled"), false);
});

test("price: $1 to $5000, at most two decimals, stored in cents", () => {
  assert.deepEqual(parsePrice("149"), { ok: true, cents: 14900 });
  assert.deepEqual(parsePrice("149.5"), { ok: true, cents: 14950 });
  assert.deepEqual(parsePrice("149.05"), { ok: true, cents: 14905 });
  assert.deepEqual(parsePrice(" $1,250.00 "), { ok: true, cents: 125000 });
  assert.deepEqual(parsePrice("1"), { ok: true, cents: 100 });
  assert.deepEqual(parsePrice("5000"), { ok: true, cents: 500000 });
  assert.equal(parsePrice("0.99").ok, false);
  assert.equal(parsePrice("5000.01").ok, false);
  assert.equal(parsePrice("0").ok, false);
  assert.equal(parsePrice("-5").ok, false);
  assert.equal(parsePrice("12.345").ok, false);
  assert.equal(parsePrice("1e3").ok, false);
  assert.equal(parsePrice("abc").ok, false);
  assert.equal(parsePrice("").ok, false);
  assert.equal(parsePrice(null).ok, false);
  assert.equal(parsePrice("12.").ok, false);
});

test("amount formatting for Shopify's MoneyInput and the card", () => {
  assert.equal(centsToAmount(14950), "149.50");
  assert.equal(centsToAmount(100), "1.00");
  assert.equal(centsToAmount(500000), "5000.00");
  assert.equal(centsToAmount(14905), "149.05");
  assert.equal(formatUsd(14950), "$149.50");
});

test("request: needs a note or a data type; unknown types and bad domains are refused", () => {
  assert.equal(validateRequest({ note: "", dataTypes: [] }).ok, false);
  assert.equal(validateRequest({ note: "   ", dataTypes: ["nope"] }).ok, false);
  const r = validateRequest({ note: " all of it ", dataTypes: ["orders", "products", "bogus", "products"], sourceStore: "https://Old-Shop.myshopify.com/admin" });
  assert.equal(r.ok, true);
  assert.equal(r.note, "all of it");
  assert.deepEqual(r.dataTypes, ["products", "orders"]);
  assert.equal(r.sourceStore, "old-shop.myshopify.com");
  assert.equal(validateRequest({ dataTypes: ["pages"], sourceStore: "<script>" }).ok, false);
  assert.equal(validateRequest({ dataTypes: ["pages"], sourceStore: "" }).sourceStore, null);
  assert.equal(validateRequest({ note: "x".repeat(5000) }).note.length, 2000);
  assert.deepEqual(cleanDataTypes("customers"), ["customers"]);
  assert.equal(cleanStoreDomain("shop.example.com"), "shop.example.com");
  assert.equal(cleanStoreDomain("no spaces.com"), null);
  assert.equal(cleanStoreDomain("localhost"), null);
});

test("a returned charge pays the quote only when ACTIVE, named for it and for the quoted USD amount", () => {
  const quote = { id: "clq_abcdefgh12345678", amountCents: 14950 };
  const good = { status: "ACTIVE", name: chargeName(quote.id), price: { amount: "149.5", currencyCode: "USD" } };
  assert.equal(purchasePaysQuote(good, quote), true);
  assert.equal(purchasePaysQuote({ ...good, status: "PENDING" }, quote), false);
  assert.equal(purchasePaysQuote({ ...good, status: "DECLINED" }, quote), false);
  assert.equal(purchasePaysQuote({ ...good, name: chargeName("another-quote") }, quote), false);
  assert.equal(purchasePaysQuote({ ...good, price: { amount: "1.00", currencyCode: "USD" } }, quote), false);
  assert.equal(purchasePaysQuote({ ...good, price: { amount: "149.50", currencyCode: "EUR" } }, quote), false);
  assert.equal(purchasePaysQuote(null, quote), false);
  assert.equal(purchasePaysQuote(good, null), false);
});

test("charge_id from Shopify's return URL becomes an AppPurchaseOneTime GID, nothing else", () => {
  assert.equal(purchaseGid("123456"), "gid://shopify/AppPurchaseOneTime/123456");
  assert.equal(purchaseGid("gid://shopify/AppPurchaseOneTime/99"), "gid://shopify/AppPurchaseOneTime/99");
  assert.equal(purchaseGid("gid://shopify/AppSubscription/99"), null);
  assert.equal(purchaseGid("12; drop"), null);
  assert.equal(purchaseGid(""), null);
  assert.equal(purchaseGid(null), null);
});

test("quote data types are ones the app migrates and are translated", () => {
  const migrate = fs.readFileSync(new URL("../app/routes/app.migrate.jsx", import.meta.url), "utf8");
  for (const [id] of QUOTE_DATA_TYPES) assert.ok(migrate.includes(`id: "${id}"`), id);
  const card = fs.readFileSync(new URL("../app/components/MigrationQuoteCard.jsx", import.meta.url), "utf8");
  const server = fs.readFileSync(new URL("../app/migration-quote.server.js", import.meta.url), "utf8");
  const lib = fs.readFileSync(new URL("../app/lib/migration-quote.js", import.meta.url), "utf8");
  const keys = new Set([
    ...[...card.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)),
    ...QUOTE_DATA_TYPES.map(([, name]) => name),
  ]);
  // Merchant-facing errors the card shows through t(error). The price errors
  // and "no longer open" are for the owner's English-only dashboard.
  const ownerOnly = new Set([
    "Enter a price.",
    "Use a number with at most two decimals, like 149 or 149.50.",
    "That price is too large.",
    "This quote is no longer open.",
  ]);
  for (const src of [server, lib]) {
    for (const m of src.matchAll(/error: "((?:[^"\\]|\\.)*)"/g)) {
      const k = JSON.parse(`"${m[1]}"`);
      if (!ownerOnly.has(k)) keys.add(k);
    }
  }
  for (const l of ["de", "es", "fr", "it", "ja", "pt-BR"]) {
    const j = JSON.parse(fs.readFileSync(new URL(`../app/i18n/${l}.json`, import.meta.url), "utf8"));
    for (const k of keys) assert.ok(j[k], `${l}: ${k}`);
  }
});
