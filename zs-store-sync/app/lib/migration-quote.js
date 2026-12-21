// app/lib/migration-quote.js
// One-time migration quote (owner-approved flow, 2026-12-19):
//
//   merchant asks          -> "requested"
//   owner sets a price     -> "quoted"
//   merchant pays (Shopify appPurchaseOneTimeCreate, verified ACTIVE) -> "paid"
//   merchant says no       -> "declined"
//   merchant withdraws / owner closes / store uninstalls -> "cancelled"
//
// A store has at most one open quote (requested or quoted); the migration
// 20261219120000_migration_quote backs that with a partial unique index.
// Pure, so the routes and the tests share the rules.

export const QUOTE_STATUSES = ["requested", "quoted", "paid", "declined", "cancelled"];
export const OPEN_STATUSES = ["requested", "quoted"];

// Which status may follow which. Paid, declined and cancelled are final.
const NEXT = {
  requested: ["quoted", "cancelled"],
  quoted: ["quoted", "paid", "declined", "cancelled"], // quoted -> quoted = owner changes the price
  paid: [],
  declined: [],
  cancelled: [],
};

export function canTransition(from, to) {
  return (NEXT[from] || []).includes(to);
}

export function isOpenStatus(status) {
  return OPEN_STATUSES.includes(status);
}

// Price limits, in US dollars.
export const MIN_PRICE = 1;
export const MAX_PRICE = 5000;

// "149", "149.5", "149.50", "$1,250.00" -> cents, or an error. At most two
// decimals; nothing below MIN_PRICE or above MAX_PRICE.
export function parsePrice(raw) {
  const s = String(raw ?? "").trim().replace(/^\$/, "").replace(/,/g, "").trim();
  if (!s) return { ok: false, error: "Enter a price." };
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { ok: false, error: "Use a number with at most two decimals, like 149 or 149.50." };
  const [whole, frac = ""] = s.split(".");
  const cents = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  if (!Number.isSafeInteger(cents)) return { ok: false, error: "That price is too large." };
  if (cents < MIN_PRICE * 100) return { ok: false, error: `The lowest price is $${MIN_PRICE}.` };
  if (cents > MAX_PRICE * 100) return { ok: false, error: `The highest price is $${MAX_PRICE}.` };
  return { ok: true, cents };
}

// 14950 -> "149.50" (the decimal string Shopify's MoneyInput takes).
export function centsToAmount(cents) {
  const n = Math.round(Number(cents) || 0);
  return `${Math.floor(n / 100)}.${String(n % 100).padStart(2, "0")}`;
}

// 14950 -> "$149.50"
export function formatUsd(cents) {
  return `$${centsToAmount(cents)}`;
}

// What the merchant may ask to have copied: the data types the app migrates
// (ALL_TYPES in app.migrate.jsx), plus "other" for anything else in the note.
export const QUOTE_DATA_TYPES = [
  ["products", "Products"],
  ["collections", "Collections"],
  ["customers", "Customers"],
  ["orders", "Orders"],
  ["pages", "Pages"],
  ["blogPosts", "Blog Posts"],
  ["discounts", "Discounts"],
  ["files", "Files"],
  ["menus", "Menus"],
  ["redirects", "Redirects"],
  ["metaobjects", "Metaobjects"],
  ["metafields", "Metafields"],
  ["inventory", "Stock levels"],
  ["translations", "Translations"],
  ["giftCards", "Gift cards"],
  ["policies", "Store policies"],
  ["markets", "Markets"],
  ["shipping", "Shipping"],
];
const TYPE_IDS = new Set(QUOTE_DATA_TYPES.map(([id]) => id));

// Keeps only known ids, each once, in the list's order.
export function cleanDataTypes(values) {
  const picked = new Set((Array.isArray(values) ? values : [values]).map((v) => String(v || "").trim()));
  return QUOTE_DATA_TYPES.map(([id]) => id).filter((id) => picked.has(id) && TYPE_IDS.has(id));
}

export const NOTE_MAX = 2000;
export const MESSAGE_MAX = 1000;

// The other store's address, if given: a bare domain (no scheme, path or
// spaces), lower case. Anything else is dropped rather than stored.
export function cleanStoreDomain(raw) {
  const s = String(raw || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!s) return null;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s) && s.length <= 255 ? s : null;
}

// Validates a merchant's request. Needs a note or at least one data type.
export function validateRequest({ note, dataTypes, sourceStore }) {
  const text = String(note || "").trim().slice(0, NOTE_MAX);
  const types = cleanDataTypes(dataTypes || []);
  if (!text && !types.length) return { ok: false, error: "Tell us what to copy: tick a data type or write a note." };
  const rawStore = String(sourceStore || "").trim();
  const store = cleanStoreDomain(rawStore);
  if (rawStore && !store) return { ok: false, error: "Enter the other store's address like store-name.myshopify.com, or leave it empty." };
  return { ok: true, note: text, dataTypes: types, sourceStore: store };
}

// The one-time charge's name. It carries the quote id, so a returned purchase
// is matched to this exact quote and not to another one of the same price.
export function chargeName(quoteId) {
  return `ZS Store Sync & Backup one-time migration (quote ${String(quoteId).slice(-8)})`;
}

// Numeric id out of a returned charge_id or GID -> AppPurchaseOneTime GID.
export function purchaseGid(raw) {
  const s = String(raw ?? "").trim();
  const id = s.startsWith("gid://shopify/AppPurchaseOneTime/") ? s.split("/").pop() : s;
  return /^\d{1,20}$/.test(id) ? `gid://shopify/AppPurchaseOneTime/${id}` : null;
}

// Does this AppPurchaseOneTime node pay for this quote? It must be ACTIVE,
// carry the quote's charge name, and charge the quoted amount in USD.
export function purchasePaysQuote(node, quote) {
  if (!node || !quote) return false;
  if (node.status !== "ACTIVE") return false;
  if (node.name !== chargeName(quote.id)) return false;
  const amt = node.price?.amount;
  const cur = node.price?.currencyCode;
  if (cur && cur !== "USD") return false;
  const paid = parsePriceLoose(amt);
  return paid != null && paid === quote.amountCents;
}

function parsePriceLoose(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
