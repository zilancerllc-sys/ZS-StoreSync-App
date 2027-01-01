// Signed identity for Zilancer's own live chat (support.zilancer.com), which
// replaces Tawk.to (owner, 2026-11-23). The merchant is never asked for an email:
// the chat learns who they are from this token, signed with a secret only this
// app and the chat server hold (ZILANCER_CHAT_SECRET here). Without the secret
// there is no token and so no chat; the email link still works.
//
// token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, body))
// payload = { app, shop, name, email, store: {flat facts, <=30 keys}, exp }
import crypto from "node:crypto";
import { isNoEmail } from "./no-email.js";

const TTL_S = 12 * 60 * 60;
const FACTS_TTL_MS = 60 * 60 * 1000; // the shop's name/plan/country change rarely
const facts = new Map(); // shop -> { at, value }

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export function chatSecret() {
  // eslint-disable-next-line no-undef
  return process.env.ZILANCER_CHAT_SECRET || "";
}

export function signChatToken(payload, secret = chatSecret()) {
  if (!secret) return null;
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac("sha256", secret).update(body).digest());
  return `${body}.${sig}`;
}

// Only flat string/number/boolean values, at most 30 keys (the chat server's rule).
export function flatStore(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (Object.keys(out).length >= 30) break;
    if (v == null) continue;
    if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

async function shopFacts(admin, shop) {
  const hit = facts.get(shop);
  if (hit && Date.now() - hit.at < FACTS_TTL_MS) return hit.value;
  let value = {};
  try {
    const res = await admin.graphql(`{ shop { name email currencyCode plan { publicDisplayName } shopAddress { countryCodeV2 } primaryDomain { url } } }`);
    const s = (await res.json())?.data?.shop || {};
    value = {
      name: s.name || null,
      email: s.email || null,
      currency: s.currencyCode || null,
      shopifyPlan: s.plan?.publicDisplayName || null,
      country: s.shopAddress?.countryCodeV2 || null,
      storeUrl: s.primaryDomain?.url || `https://${shop}`,
    };
  } catch {
    value = { storeUrl: `https://${shop}` };
  }
  facts.set(shop, { at: Date.now(), value });
  return value;
}

// Never throws: null when there is no secret or anything fails (then no chat).
// setupP is the layout loader's own promise, so the check runs once.
export async function chatIdentity({ admin, shop, email, plan, setupP }) {
  if (!chatSecret()) return null;
  try {
    const { default: prisma } = await import("../db.server.js");
    const [f, contact, connectedStores, copyRuns, schedules, setup] = await Promise.all([
      shopFacts(admin, shop),
      prisma.merchantContact.findUnique({ where: { shop }, select: { installedAt: true } }).catch(() => null),
      prisma.storeConnection.count({ where: { ownerShop: shop } }).catch(() => null),
      prisma.migrationJob.count({ where: { shop } }).catch(() => null),
      prisma.syncSchedule.count({ where: { ownerShop: shop, enabled: true } }).catch(() => null),
      Promise.resolve(setupP).catch(() => null),
    ]);
    const payload = {
      app: "zs-store-sync",
      shop,
      name: f.name || shop.replace(/\.myshopify\.com$/, ""),
      email: email || f.email || "",
      store: flatStore({
        storeName: f.name,
        storeUrl: f.storeUrl,
        appPlan: plan || "free",
        shopifyPlan: f.shopifyPlan,
        country: f.country,
        currency: f.currency,
        installedAt: contact?.installedAt ? new Date(contact.installedAt).toISOString().slice(0, 10) : null,
        connectedStores,
        copyRuns,
        autoSyncsOn: schedules,
        setupStatus: setup?.code || null,
      }),
      exp: Math.floor(Date.now() / 1000) + TTL_S,
    };
    const token = signChatToken(payload);
    console.log(`[chat] identity for ${shop}: ${token ? "signed" : "none"} (${Object.keys(payload.store).length} store facts)`);
    return token;
  } catch (e) {
    console.error("[chat-identity]", e?.message || e);
    return null;
  }
}

// A store has just installed the app (owner, 2027-01-01, same as ZS Bundles): most stores that leave
// do so within minutes. The chat gets a hello offering the free setup, waiting on the bubble when
// the merchant first uses the page, and the team is told at once. Nothing is emailed to the
// merchant. Stores the owner said not to contact are left out. Never throws.
const WELCOME_URL = "https://support.zilancer.com/api/support/welcome";
const HELLO_GAP_MS = 10 * 60 * 1000; // afterAuth can run twice at once
const helloAt = new Map(); // shop -> ms
export const INSTALL_HELLO = [
  "Hi, thanks for installing ZS Store Sync & Backup!",
  "",
  "Want us to set up your first copy for you? It's free. Tell us which store you're copying from and what you'd like to move, and we'll help you get it running.",
  "",
  "The Free plan copies up to 30 products, 10 collections and 20 pages, so you can try it first. You don't need a card. Any question, just write here.",
].join("\n");

export async function sayHelloOnInstall({ admin, shop, email, kind = "install" }) {
  if (!chatSecret() || isNoEmail({ shop, email })) return false;
  if (Date.now() - (helloAt.get(shop) || 0) < HELLO_GAP_MS) return false;
  helloAt.set(shop, Date.now());
  try {
    const f = await shopFacts(admin, shop);
    if (isNoEmail({ shop, email: f.email })) return false;
    const token = signChatToken({
      app: "zs-store-sync",
      shop,
      purpose: "install",
      kind,
      message: INSTALL_HELLO,
      name: f.name || shop.replace(/\.myshopify\.com$/, ""),
      email: email || f.email || "",
      store: flatStore({
        storeName: f.name,
        storeUrl: f.storeUrl,
        appPlan: "free",
        shopifyPlan: f.shopifyPlan,
        country: f.country,
        currency: f.currency,
        installedAt: new Date().toISOString().slice(0, 10),
      }),
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    for (let tries = 0; tries < 2; tries++) {
      try {
        const res = await fetch(WELCOME_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Support-App": "zs-store-sync" },
          body: JSON.stringify({ token }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          console.log(`[install hello] ${shop}: sent (${kind})`);
          return true;
        }
        console.error("[install hello]", res.status);
        if (res.status < 500) return false;
      } catch (e) {
        console.error("[install hello]", e?.message || e);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  } catch (e) {
    console.error("[install hello]", e?.message || e);
  }
  return false;
}
