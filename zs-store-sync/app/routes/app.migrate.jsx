import { networkSafeAction } from "../network-safe.js";
import { useState, useEffect, useRef } from "react";
import {
  useLoaderData,
  useFetcher,
  useLocation,
  useRevalidator,
  Link as RouterLink,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getUsage, filterAllowedTypes } from "../credits.server";
import {
  verifyConnectionCode,
  codeAttemptBlockedFor,
  recordCodeFailure,
  isShopDomain,
  getVerifiedConnection,
  listConnections,
  disconnectSource,
  lookupBlockedFor,
  recordLookup,
} from "../connection.server";
import { startMigrationJob, getActiveJob } from "../jobs.server";
import { brandStyles } from "./zs-styles.js";
import { useT } from "../i18n";
import { tStatus } from "../lib/status-text.js";
import { ProductFilterFields, NewTypeNotes } from "../components/ProductFilterFields";
import { Languages, Warehouse, Gift, ScrollText, MapPin, Truck, Globe, Building2, Repeat, ListChecks } from "lucide-react";
import { StopRunButton } from "../components/StopRunButton";
import ConfirmPanel from "../components/ConfirmPanel";
import { runInProgress, runTone } from "../lib/admin-ui.js";
import { toShopDomain } from "../lib/shop-domain";
import { COPY_GROUPS } from "../components/AppSidebar.jsx";
import { productFilterFromForm } from "../lib/product-filter";
import {
  ArrowLeftRight,
  Package,
  Layers,
  FileText,
  Image,
  Users,
  ShoppingCart,
  Boxes,
  Tag,
  Link2,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RotateCw,
  Percent,
  Menu,
  Shuffle,
  Newspaper,
  KeyRound,
  Trash2,
  Check,
} from "lucide-react";

// ─── Loader ──────────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const connections = await listConnections(shop);

  const usage = await getUsage(shop);
  const run = runInProgress(await getActiveJob(shop), "migrate");

  return {
    shop,
    run,
    connections: connections.map((c) => ({
      id: c.id,
      sourceShop: c.sourceShop,
      label: c.label,
      authorized: c.authorized,
      codeVerified: c.codeVerified,
      // Pre-format on the server so the client renders identical text.
      // Calling toLocaleDateString() during render causes an SSR/client
      // hydration mismatch (different timezone/locale) which breaks
      // interactivity (e.g. clicking a store to select it) on this route.
      lastUsedLabel: c.lastUsedAt
        ? new Intl.DateTimeFormat("en-US", {
            year: "numeric",
            month: "numeric",
            day: "numeric",
            timeZone: "UTC",
          }).format(c.lastUsedAt)
        : null,
    })),
    plan: usage.plan,
    allowedTypes: usage.allowedTypes,
    limits: usage.limits,
    remaining: usage.remaining,
    allowsOverage: usage.allowsOverage,
  };
};

// ─── Action ──────────────────────────────────────────────────────────────────
// A dropped connection shows an inline error on the card, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = form.get("intent");

  // ── Connect / verify a source store (requires connection code) ─────────────
  if (intent === "connect") {
    // The same reading as Get Started: an admin link or the bare store name
    // works too, and the answers say what to type instead.
    const raw = String(form.get("sourceShop") || "").trim();
    const sourceShop = toShopDomain(raw);
    const code = String(form.get("code") || "").trim();

    if (!isShopDomain(sourceShop)) {
      if (raw.includes(".")) {
        return {
          ok: false,
          error: "That looks like a custom domain. Use the store's .myshopify.com address: open ZS Store Sync & Backup on that store, choose “Copy FROM this store”, and copy the address shown there.",
        };
      }
      return {
        ok: false,
        error: "Enter the other store's address, like my-store.myshopify.com",
      };
    }
    if (sourceShop === shop) {
      return {
        ok: false,
        error:
          "That's this store. Enter the OTHER store, the one that has the data. If this store has the data, choose “Copy FROM this store” instead.",
      };
    }
    if (!code) {
      return { ok: false, error: "Enter the source store's connection code." };
    }

    // SECURITY: the source store's owner must share its connection code. This
    // prevents anyone who merely knows a domain from pulling that store's data.
    const waitMin = codeAttemptBlockedFor(shop, sourceShop);
    if (waitMin) {
      return {
        ok: false,
        error: "Too many incorrect codes. Wait 15 minutes, then try again.",
      };
    }

    const codeOk = await verifyConnectionCode(sourceShop, code);
    if (!codeOk) {
      recordCodeFailure(shop, sourceShop);
      return {
        ok: false,
        error:
          "That connection code doesn't match that store. Open ZS Store Sync & Backup on the source store, choose “Copy FROM this store” in Get Started, and copy the code shown there.",
      };
    }

    const existingSession = await db.session.findFirst({
      where: { shop: sourceShop, isOnline: false },
    });
    const authorized = !!existingSession?.accessToken;

    await db.storeConnection.upsert({
      where: { ownerShop_sourceShop: { ownerShop: shop, sourceShop } },
      update: { authorized, codeVerified: true },
      create: { ownerShop: shop, sourceShop, authorized, codeVerified: true },
    });

    if (!authorized) {
      const installUrl = `/auth/login?shop=${encodeURIComponent(sourceShop)}`;
      return { ok: true, needsAuth: true, installUrl, sourceShop };
    }
    return { ok: true, needsAuth: false, authorized: true, sourceShop };
  }

  // ── Re-check authorization for a specific source ──────────────────────────
  if (intent === "recheck") {
    const sourceShop = String(form.get("sourceShop") || "").trim();
    // Only this store's own pairings, and rate-limited: otherwise the answer
    // tells anyone whether a given store has the app installed.
    const own = await db.storeConnection.findUnique({
      where: { ownerShop_sourceShop: { ownerShop: shop, sourceShop } },
      select: { id: true },
    });
    if (!own) return { ok: false, error: "That store isn't connected to this one." };
    if (lookupBlockedFor(shop)) {
      return { ok: false, error: "Too many checks. Wait 15 minutes, then try again." };
    }
    recordLookup(shop);
    const srcSession = await db.session.findFirst({
      where: { shop: sourceShop, isOnline: false },
    });
    const authorized = !!srcSession?.accessToken;
    await db.storeConnection.updateMany({
      where: { ownerShop: shop, sourceShop },
      data: { authorized },
    });
    if (!authorized) {
      const installUrl = `/auth/login?shop=${encodeURIComponent(sourceShop)}`;
      return { ok: true, needsAuth: true, installUrl, sourceShop };
    }
    return { ok: true, needsAuth: false, authorized: true, sourceShop };
  }

  // ── Disconnect a source store ──────────────────────────────────────────────
  if (intent === "disconnect") {
    const sourceShop = String(form.get("sourceShop") || "").trim();
    if (!sourceShop) return { ok: false, error: "No store specified." };

    // Remove the pairing for this owner only, with everything tied to it
    // (schedule, instant-sync queue, live stock sync, a running job) in one
    // transaction — before, the schedule kept firing and emailed "pairing
    // removed". The source store's session is its own app install — deleting
    // it would log that store out of the app, so we never touch it here.
    // (Sessions are cleaned up by the uninstall and shop/redact webhooks on
    // the source store itself.)
    await disconnectSource(shop, sourceShop);

    return { ok: true, disconnected: true, sourceShop };
  }

  // ── Run a migration (background job — the client polls for status) ─────────
  if (intent === "migrate") {
    const sourceShop = String(form.get("sourceShop") || "").trim();
    const types = String(form.get("types") || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    if (!sourceShop || types.length === 0) {
      return {
        ok: false,
        error: "Pick a source store and at least one data type.",
      };
    }

    // SECURITY: only migrate from a source that was paired with a valid code.
    const conn = await getVerifiedConnection(shop, sourceShop);
    if (!conn) {
      return {
        ok: false,
        error:
          "This source store hasn't been verified with a connection code. Reconnect it above using its code.",
      };
    }

    const { allowed, blocked } = await filterAllowedTypes(shop, types);
    if (allowed.length === 0) {
      return {
        ok: false,
        error: "Your plan doesn't include: {types}. Upgrade to continue.",
        errorVars: { types: blocked.join(", ") },
        errorTypes: blocked, // type keys: the page shows them as translated labels
      };
    }

    const usage = await getUsage(shop);
    const planLimits = usage.limits;
    const usedSoFar = usage.usage;
    const allowsOverage = usage.allowsOverage;

    const migrateLimits = {};
    const exhaustedTypes = [];
    for (const t of allowed) {
      const remaining = Math.max((planLimits[t] || 0) - (usedSoFar[t] || 0), 0);
      if (allowsOverage) {
        migrateLimits[t] = Infinity;
      } else {
        if (remaining <= 0) exhaustedTypes.push(t);
        migrateLimits[t] = remaining;
      }
    }

    // Run whatever still has quota; refuse only when nothing does. Blocking
    // the whole run over one exhausted type stopped e.g. a pages migration
    // because the month's products were used up.
    const runnable = allowed.filter((t) => !exhaustedTypes.includes(t));
    if (runnable.length === 0) {
      return {
        ok: false,
        error: "Monthly limit reached for: {types}. Upgrade your plan for more.",
        errorVars: { types: exhaustedTypes.join(", ") },
        errorTypes: exhaustedTypes,
      };
    }

    const srcSession = await db.session.findFirst({
      where: { shop: sourceShop, isOnline: false },
    });
    if (!srcSession?.accessToken) {
      return {
        ok: false,
        error: "Source store not authorized. Connect it again.",
        needsAuth: true,
        installUrl: `/auth/login?shop=${encodeURIComponent(sourceShop)}`,
      };
    }

    // one job at a time per shop
    const active = await getActiveJob(shop);
    if (active) {
      return {
        ok: false,
        error:
          "A migration or sync is already running for this store. Wait for it to finish (see History).",
      };
    }

    const jobId = await startMigrationJob({
      shop,
      sourceShop,
      mode: "migrate",
      types: runnable,
      limits: migrateLimits,
      productFilter: productFilterFromForm(form),
      options: { sellingPlansAck: form.get("sellingPlansAck") === "on" },
    });
    // null = the database rejected a second concurrent run. The getActiveJob
    // check above can be passed by two requests at once (two tabs, a double
    // submit); this is the check that cannot be raced.
    if (!jobId) {
      return {
        ok: false,
        error:
          "A migration or sync is already running for this store. Wait for it to finish (see History).",
      };
    }

    return { ok: true, started: true, jobId, blocked: [...blocked, ...exhaustedTypes] };
  }

  return { ok: false, error: "Unknown action." };
};

// ─── Styles ──────────────────────────────────────────────────────────────────
const pageStyles = `
  .zs-root { --zs-font-display:"Fraunces",Georgia,serif; --zs-font-body:"Hanken Grotesk",-apple-system,sans-serif;
    --zs-r-sm:10px; --zs-r-md:14px; --zs-r-lg:20px;
    --zs-shadow-sm:0 1px 2px rgba(58,49,40,.04),0 2px 8px rgba(58,49,40,.05);
    --zs-shadow-md:0 4px 14px rgba(58,49,40,.06),0 18px 40px rgba(58,49,40,.06);
    --zs-shadow-clay:0 10px 30px rgba(169,139,118,.28);
    font-family:var(--zs-font-body); -webkit-font-smoothing:antialiased; color:var(--zs-dark); }
  .zs-section-wrap{width:100vw;position:relative;left:50%;right:50%;margin-left:-50vw;margin-right:-50vw;padding:1.5rem;box-sizing:border-box;}
  .zs-wrap{max-width:1400px;margin:0 auto;width:100%;}
  .zs-stack>*+*{margin-top:24px;}
  @keyframes zsFadeUp{from{opacity:0;transform:translateY(14px);}to{opacity:1;transform:translateY(0);}}
  .zs-reveal{opacity:0;animation:zsFadeUp .55s cubic-bezier(.2,.7,.2,1) forwards;}
  .zs-d1{animation-delay:.04s;}.zs-d2{animation-delay:.12s;}.zs-d3{animation-delay:.20s;}
  .zs-sec-eyebrow{font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:var(--zs-clay);margin-bottom:6px;}
  .zs-sec-title{font-family:var(--zs-font-display);font-size:22px;font-weight:600;color:var(--zs-dark);margin:0 0 4px;letter-spacing:-.01em;}
  .zs-sec-sub{font-size:13px;color:var(--zs-muted);margin:0 0 16px;line-height:1.5;}
  .zs-card{background:var(--zs-white);border:1px solid var(--zs-border);border-radius:var(--zs-r-lg);padding:1.6rem;box-shadow:var(--zs-shadow-sm);}
  .zs-card-head{display:flex;align-items:center;gap:10px;margin-bottom:6px;}
  .zs-card-head h3{font-family:var(--zs-font-display);font-size:17px;font-weight:600;margin:0;color:var(--zs-dark);}
  .zs-step-num{width:26px;height:26px;border-radius:50%;background:var(--zs-clay);color:#fff;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;flex-shrink:0;}
  .zs-connect-row{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;}
  .zs-input{flex:1;min-width:220px;padding:12px 14px;border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);font-size:14px;font-family:inherit;color:var(--zs-dark);background:var(--zs-cream-soft);outline:none;transition:border-color .15s;}
  .zs-input:focus{border-color:var(--zs-clay);}
  .zs-input.code{max-width:240px;text-transform:uppercase;letter-spacing:1px;font-weight:600;}
  .zs-btn{background:var(--zs-clay);color:#fff;border:none;padding:12px 22px;border-radius:var(--zs-r-sm);font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:8px;box-shadow:var(--zs-shadow-clay);transition:transform .15s,background .15s;text-decoration:none;}
  .zs-btn:hover{transform:translateY(-2px);background:var(--zs-clay-deep);}
  .zs-btn:disabled{opacity:.5;cursor:not-allowed;transform:none;}
  .zs-btn-ghost{background:var(--zs-cream-soft);color:var(--zs-clay-deep);border:1px solid var(--zs-border);box-shadow:none;}
  .zs-btn-ghost:hover{background:var(--zs-clay-soft);}
  .zs-code-hint{display:flex;align-items:center;gap:7px;margin-top:10px;font-size:12px;color:var(--zs-muted);}
  .zs-code-hint svg{color:var(--zs-clay-deep);flex-shrink:0;}
  .zs-note{display:flex;gap:10px;align-items:flex-start;background:var(--zs-cream-tint);border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);padding:13px 15px;font-size:13px;color:var(--zs-clay-deep);line-height:1.55;}
  .zs-note svg{flex-shrink:0;margin-top:2px;}
  .zs-conn-label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:var(--zs-muted);margin:18px 0 10px;}
  .zs-conn-list{display:flex;flex-direction:column;gap:8px;}
  /* No cursor:pointer here any more — the row is a container; the store
     details inside it are the button that selects the source. */
  .zs-conn{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border:1.5px solid var(--zs-border);border-radius:var(--zs-r-sm);transition:border-color .15s,background .15s,box-shadow .15s;position:relative;}
  .zs-conn:hover{border-color:var(--zs-camel);background:var(--zs-cream-soft);}
  .zs-conn.sel{border-color:var(--zs-clay);background:var(--zs-clay-soft);box-shadow:0 0 0 3px rgba(169,139,118,.12);}
  .zs-conn.unauth{opacity:.92;}
  .zs-conn-left{display:flex;align-items:center;gap:11px;min-width:0;background:none;border:none;padding:0;font:inherit;color:inherit;text-align:left;cursor:pointer;flex:1;}
  .zs-conn-ico{width:36px;height:36px;border-radius:10px;background:var(--zs-sage-soft);color:var(--zs-sage-deep);display:flex;align-items:center;justify-content:center;flex-shrink:0;position:relative;}
  .zs-conn.sel .zs-conn-ico{background:var(--zs-clay);color:#fff;}
  .zs-conn-name{font-size:14px;font-weight:600;color:var(--zs-dark);display:flex;align-items:center;gap:8px;}
  .zs-conn-sub{font-size:11px;color:var(--zs-muted);margin-top:2px;}
  .zs-conn-right{display:flex;align-items:center;gap:8px;flex-shrink:0;}
  .zs-sel-tag{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;color:var(--zs-clay-deep);background:#fff;border:1px solid var(--zs-clay);padding:3px 9px;border-radius:20px;display:inline-flex;align-items:center;gap:4px;}
  .zs-pill{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;padding:4px 10px;border-radius:20px;border:none;font-family:inherit;cursor:default;display:inline-flex;align-items:center;gap:5px;}
  .zs-pill.ok{background:var(--zs-sage-soft);color:var(--zs-sage-deep);}
  .zs-pill.no{background:var(--zs-cream-tint);color:var(--zs-clay-deep);cursor:pointer;transition:background .15s;}
  .zs-pill.no:hover{background:var(--zs-clay-soft);}
  .zs-remove{width:30px;height:30px;border-radius:8px;border:1px solid var(--zs-border);background:#fff;color:var(--zs-muted);display:flex;align-items:center;justify-content:center;cursor:pointer;transition:all .15s;flex-shrink:0;}
  .zs-remove:hover{border-color:#e0a0a0;background:#fbeaea;color:#9a3412;}
  .zs-conn-name{overflow-wrap:anywhere;flex-wrap:wrap;}
  /* Phones: the status and the remove button go under the store's name. */
  @media(max-width:640px){
    .zs-conn{flex-wrap:wrap;gap:10px;}
    .zs-conn-left{flex:1 1 100%;}
    .zs-conn-left>div:last-child{min-width:0;}
    .zs-conn-right{width:100%;justify-content:space-between;flex-shrink:1;min-width:0;}
    .zs-conn-right .zs-pill{text-align:left;white-space:normal;}
  }
  .zs-types{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-top:14px;}
  .zs-type-chk{display:flex;align-items:center;gap:9px;padding:12px;border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);cursor:pointer;transition:all .15s;user-select:none;background:none;font:inherit;color:inherit;text-align:left;width:100%;}
  .zs-type-chk:hover{border-color:var(--zs-camel);}
  .zs-type-chk.on{border-color:var(--zs-clay);background:var(--zs-clay-soft);}
  .zs-type-chk.locked{border-style:dashed;text-decoration:none;box-sizing:border-box;}
  .zs-type-chk.locked .ico{opacity:.6;}
  .zs-type-chk.locked .lk{color:var(--zs-clay-deep);}
  .zs-type-chk>div:last-child{min-width:0;}
  .zs-type-chk .ico{width:32px;height:32px;border-radius:9px;background:var(--zs-cream-soft);color:var(--zs-clay-deep);display:flex;align-items:center;justify-content:center;flex-shrink:0;}
  .zs-type-chk .nm{overflow-wrap:anywhere;hyphens:auto;font-size:13px;font-weight:600;color:var(--zs-dark);}
  .zs-type-chk .lk{font-size:10px;font-weight:700;color:var(--zs-clay-deep);text-transform:uppercase;}
  .zs-banner{display:flex;align-items:flex-start;gap:10px;padding:13px 15px;border-radius:var(--zs-r-sm);font-size:13px;line-height:1.5;margin-top:14px;}
  .zs-banner.err{background:#fbeaea;color:#9a3412;border:1px solid #f3d2d2;}
  .zs-banner.ok{background:var(--zs-sage-soft);color:var(--zs-sage-deep);border:1px solid #d9e0c4;}
  .zs-banner.warn{background:#fff6e5;color:#6b4a0d;border:1px solid #f0d199;}
  .zs-banner>svg{flex-shrink:0;margin-top:1px;}
  .zs-banner.info{background:var(--zs-cream-tint);color:var(--zs-clay-deep);border:1px solid var(--zs-border);}
  .zs-banner .gbtn{margin-left:auto;flex-shrink:0;background:var(--zs-clay);color:#fff;border:none;padding:7px 13px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:6px;text-decoration:none;}
  .zs-banner.wrap{flex-wrap:wrap;}
  .zs-banner.wrap>span{flex:1 1 220px;min-width:0;overflow-wrap:anywhere;}
  .zs-log{margin-top:14px;background:var(--zs-dark);border-radius:var(--zs-r-md);padding:14px 16px;max-height:280px;overflow:auto;font-family:ui-monospace,Menlo,monospace;font-size:12px;line-height:1.7;color:rgba(255,255,255,.8);}
  .zs-log div{white-space:pre-wrap;}
  .zs-result{display:grid;grid-template-columns:repeat(5,1fr);gap:10px;margin-top:14px;}
  .zs-result .box{background:var(--zs-cream-soft);border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);padding:14px;text-align:center;}
  .zs-result .v{font-family:var(--zs-font-display);font-size:24px;font-weight:600;color:var(--zs-dark);}
  .zs-result .l{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--zs-muted);margin-top:4px;}
  .zs-spin{animation:zsRot 1s linear infinite;}
  @keyframes zsRot{to{transform:rotate(360deg);}}
  @media(max-width:780px){.zs-types{grid-template-columns:repeat(2,minmax(0,1fr));}.zs-result{grid-template-columns:repeat(2,minmax(0,1fr));}.zs-input.code{max-width:none;}}
  @media(max-width:420px){.zs-type-chk{padding:10px 8px;gap:7px;}.zs-type-chk .ico{width:26px;height:26px;}.zs-type-chk .nm{font-size:12px;}}
`;

const PLAN_NAME = { free: "Free", starter: "Starter", growth: "Growth", pro: "Pro" };

const ALL_TYPES = [
  { id: "products", name: "Products", icon: <Package size={16} /> },
  { id: "collections", name: "Collections", icon: <Layers size={16} /> },
  { id: "pages", name: "Pages", icon: <FileText size={16} /> },
  { id: "discounts", name: "Discounts", icon: <Percent size={16} /> },
  { id: "files", name: "Files", icon: <Image size={16} /> },
  { id: "menus", name: "Menus", icon: <Menu size={16} /> },
  { id: "redirects", name: "Redirects", icon: <Shuffle size={16} /> },
  { id: "metaobjects", name: "Metaobjects", icon: <Boxes size={16} /> },
  { id: "blogPosts", name: "Blog Posts", icon: <Newspaper size={16} /> },
  { id: "metafields", name: "Metafields", icon: <Tag size={16} /> },
  { id: "orders", name: "Orders", icon: <ShoppingCart size={16} /> },
  { id: "customers", name: "Customers", icon: <Users size={16} /> },
  { id: "inventory", name: "Stock levels", icon: <Warehouse size={16} /> },
  { id: "translations", name: "Translations", icon: <Languages size={16} /> },
  { id: "giftCards", name: "Gift cards", icon: <Gift size={16} /> },
  { id: "policies", name: "Store policies", icon: <ScrollText size={16} /> },
  { id: "locations", name: "Locations", icon: <MapPin size={16} /> },
  { id: "shipping", name: "Shipping", icon: <Truck size={16} /> },
  { id: "markets", name: "Markets", icon: <Globe size={16} /> },
  { id: "b2b", name: "B2B companies", icon: <Building2 size={16} /> },
  { id: "sellingPlans", name: "Selling plans", icon: <Repeat size={16} /> },
];

// The running log keeps the newest line in view, unless the merchant has
// scrolled up to read something — then it stays where they put it until they
// scroll back to the bottom.
// eslint-disable-next-line react/prop-types
function FollowLog({ lines }) {
  const ref = useRef(null);
  const follow = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  const onScroll = () => {
    const el = ref.current;
    if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  return (
    <div className="zs-log" ref={ref} onScroll={onScroll}>
      {/* eslint-disable-next-line react/prop-types */}
      {lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
}

export default function Migrate() {
  const t = useT();
  const { connections, allowedTypes, remaining, limits, plan, allowsOverage, run } =
    useLoaderData();
  const connectFetcher = useFetcher();
  const recheckFetcher = useFetcher();
  const disconnectFetcher = useFetcher();
  const runFetcher = useFetcher();
  const jobFetcher = useFetcher();
  // The poll timer outlives the render that created it, so it must read the
  // fetcher's state through a ref. Reading the captured `jobFetcher` froze it
  // at whatever state it had then — if that was "loading" (the post-action
  // revalidation of the previous job), a second run on the same page was
  // never polled and sat on its spinner forever.
  const jobFetcherRef = useRef(jobFetcher);
  jobFetcherRef.current = jobFetcher;
  const revalidator = useRevalidator();
  // A migration that was already running when the page opened is picked up again.
  const [activeJobId, setActiveJobId] = useState(run.jobId);

  // A pairing is usable only while the source is installed AND the code it
  // was made with is still that store's code. Unverified rows (the source
  // changed its code) used to show "Authorized", got pre-selected, and the
  // run then failed with "hasn't been verified".
  const usable = (c) => c.authorized && c.codeVerified;
  const codeRef = useRef(null);
  const [selectedSource, setSelectedSource] = useState(
    connections.find(usable)?.sourceShop || "",
  );
  const [domain, setDomain] = useState("");
  const [code, setCode] = useState("");
  // Pre-tick only types that can still copy something this month: a type at
  // 0 left (e.g. Pages 0/200) would only add a "limit reached" line to the run.
  const hasRoom = (id) => allowedTypes.includes(id) && (allowsOverage || (remaining[id] ?? 0) > 0);
  const [picked, setPicked] = useState(() => ["products", "collections", "pages"].filter(hasRoom));

  // Sidebar links like #copy-customers tick that group of data types (the
  // ones this plan allows) and scroll to step 2; app.jsx does the scrolling.
  const { hash } = useLocation();
  useEffect(() => {
    const group = COPY_GROUPS[hash.replace(/^#copy-/, "")];
    if (!hash.startsWith("#copy-") || !group) return;
    const allowed = group.filter(hasRoom);
    if (allowed.length) setPicked(allowed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash]);
  // { shop, url } of a source store that still needs the app. The link is shown
  // for the merchant to press: a window opened after a request is blocked.
  const [install, setInstall] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(null);

  const connecting = connectFetcher.state !== "idle";
  const rechecking = recheckFetcher.state !== "idle";

  const job = jobFetcher.data?.job;
  const jobRunning =
    !!activeJobId && (!job || job.id !== activeJobId || !job.finished);
  const running = runFetcher.state !== "idle" || jobRunning;

  // when the action reports the job started, begin polling it
  useEffect(() => {
    if (runFetcher.data?.started && runFetcher.data.jobId) {
      setActiveJobId(runFetcher.data.jobId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runFetcher.data]);

  // poll the job status every 2.5s until it reaches a terminal state
  useEffect(() => {
    if (!activeJobId) return undefined;
    if (job?.id === activeJobId && job?.finished) {
      revalidator.revalidate(); // refresh remaining quota numbers
      return undefined;
    }
    const poll = () => {
      if (jobFetcherRef.current.state === "idle") {
        jobFetcherRef.current.load(`/app/jobs/${activeJobId}`);
      }
    };
    poll();
    const timer = setInterval(poll, 2500);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJobId, job?.id, job?.finished]);

  useEffect(() => {
    const d = connectFetcher.data;
    if (d?.needsAuth && d?.installUrl) {
      setInstall({ shop: d.sourceShop, url: d.installUrl });
    } else if (d?.authorized) {
      setSelectedSource(d.sourceShop);
      revalidator.revalidate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectFetcher.data]);

  useEffect(() => {
    const d = recheckFetcher.data;
    if (d?.authorized) {
      setSelectedSource(d.sourceShop);
      setInstall(null);
      revalidator.revalidate();
    } else if (d?.needsAuth && d?.installUrl) {
      setInstall({ shop: d.sourceShop, url: d.installUrl });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recheckFetcher.data]);

  // after disconnect, clear selection if it was the removed one + refresh
  useEffect(() => {
    const d = disconnectFetcher.data;
    if (d?.disconnected) {
      if (selectedSource === d.sourceShop) setSelectedSource("");
      setConfirmRemove(null);
      revalidator.revalidate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disconnectFetcher.data]);

  const toggleType = (id) => {
    if (!allowedTypes.includes(id)) return;
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };

  const doDisconnect = (sourceShop) => {
    const fd = new FormData();
    fd.append("intent", "disconnect");
    fd.append("sourceShop", sourceShop);
    disconnectFetcher.submit(fd, { method: "post" });
  };

  const typeName = (id) => t(ALL_TYPES.find((x) => x.id === id)?.name || id);

  const cData = connectFetcher.data;
  const result = runFetcher.data;
  const authedConns = connections.filter(usable);

  return (
    <s-page heading={t("New Migration")} inlineSize="large">
      <style dangerouslySetInnerHTML={{ __html: brandStyles + pageStyles }} />
      <div className="zs-section-wrap">
        <div className="zs-root">
          <div className="zs-wrap zs-stack">
            <div className="zs-reveal zs-d1">
              <div className="zs-sec-eyebrow">{t("Store → Store")}</div>
              <h2 className="zs-sec-title">{t("Start a Migration")}</h2>
              <p className="zs-sec-sub">
                {t("Connect the store you want to copy {from}, choose what to move, and run it into this store. Duplicates are skipped automatically · {plan} plan", {
                  from: <em>{t("from")}</em>,
                  plan: <b>{t(PLAN_NAME[plan] || plan)}</b>,
                })}
                {allowsOverage ? ` · ${t("overage billed per item")}` : ""}.
              </p>
            </div>

            {/* Step 1 */}
            <div className="zs-card zs-reveal zs-d1" id="connect">
              <div className="zs-card-head">
                <span className="zs-step-num">1</span>
                <h3>{t("Connect a source store")}</h3>
              </div>
              <p className="zs-sec-sub" style={{ margin: 0 }}>
                {t("Enter the Shopify domain of the store you want to pull data from, plus its connection code. You can connect several and pick one each time.")}
              </p>

              <connectFetcher.Form method="post">
                <input type="hidden" name="intent" value="connect" />
                <div className="zs-connect-row">
                  <input
                    className="zs-input"
                    name="sourceShop"
                    placeholder="my-old-store.myshopify.com"
                    aria-label={t("Source store domain")}
                    value={domain}
                    onChange={(e) => setDomain(e.target.value)}
                  />
                  <input
                    className="zs-input code"
                    ref={codeRef}
                    name="code"
                    placeholder={t("Code · ZS7K-92QT")}
                    aria-label={t("Connection code")}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                  <button className="zs-btn" disabled={connecting}>
                    {connecting ? (
                      <>
                        <Loader2 size={15} className="zs-spin" /> {t("Connecting…")}
                      </>
                    ) : (
                      <>
                        <Link2 size={15} /> {t("Connect")}
                      </>
                    )}
                  </button>
                </div>
              </connectFetcher.Form>

              <div className="zs-code-hint">
                <KeyRound size={14} />
                <span>
                  {t("The code is shown on the source store in ZS Store Sync & Backup → Get Started → “Copy FROM this store”.")}{" "}
                  {connections.length === 0 && (
                    <RouterLink to="/app/start?role=to">{t("First time? Use the step-by-step setup.")}</RouterLink>
                  )}
                </span>
              </div>

              {cData?.error && (
                <div className="zs-banner err">
                  <AlertCircle size={16} /> {t(cData.error)}
                </div>
              )}
              {recheckFetcher.data?.error && (
                <div className="zs-banner err">
                  <AlertCircle size={16} /> {t(recheckFetcher.data.error)}
                </div>
              )}

              {install && (
                <div className="zs-banner info wrap" role="status">
                  <Link2 size={16} />
                  <span>
                    {t("The app is not installed on {shop} yet. Install it there, then come back and press {button}.", {
                      shop: <b>{install.shop}</b>,
                      button: <b>“{t("I’ve authorized")}”</b>,
                    })}
                  </span>
                  <a className="gbtn" href={install.url} target="_blank" rel="noreferrer">
                    {t("Install it there")}
                  </a>
                  <button
                    type="button"
                    className="gbtn"
                    onClick={() => {
                      const fd = new FormData();
                      fd.append("intent", "recheck");
                      fd.append("sourceShop", install.shop);
                      recheckFetcher.submit(fd, { method: "post" });
                    }}
                  >
                    {rechecking ? (
                      <>
                        <Loader2 size={13} className="zs-spin" /> {t("Checking…")}
                      </>
                    ) : (
                      <>
                        <RotateCw size={13} /> {t("I’ve authorized")}
                      </>
                    )}
                  </button>
                </div>
              )}

              {connections.length > 0 && (
                <>
                  <div className="zs-conn-label">
                    {t("Connected stores — click one to select it as the source")}
                  </div>
                  <div className="zs-conn-list">
                    {connections.map((c) => {
                      const isSel = selectedSource === c.sourceShop;
                      const isConfirming = confirmRemove === c.sourceShop;
                      return (
                        <div
                          key={c.id}
                          className={`zs-conn ${isSel ? "sel" : ""} ${usable(c) ? "" : "unauth"}`}
                        >
                          {/* The row itself is not the control: it already
                              contains buttons, and nesting interactive
                              elements is invalid. The store's details are the
                              button, so selecting a source works by keyboard
                              without swallowing the actions on the right. */}
                          <button
                            type="button"
                            className="zs-conn-left"
                            aria-pressed={isSel}
                            onClick={() =>
                              !isConfirming && usable(c) && setSelectedSource(c.sourceShop)
                            }
                          >
                            <div className="zs-conn-ico">
                              {isSel ? (
                                <Check size={17} />
                              ) : (
                                <Package size={17} />
                              )}
                            </div>
                            <div>
                              <div className="zs-conn-name">
                                {c.sourceShop}
                                {isSel && (
                                  <span className="zs-sel-tag">
                                    <Check size={10} /> {t("Selected")}
                                  </span>
                                )}
                              </div>
                              <div className="zs-conn-sub">
                                {c.lastUsedLabel
                                  ? t("Last used {date}", { date: c.lastUsedLabel })
                                  : t("Never used")}
                              </div>
                            </div>
                          </button>

                          {/* No stopPropagation needed any more — the row is a
                              plain container, so these clicks were never going
                              to bubble into a selection. */}
                          <div className="zs-conn-right">
                            {isConfirming ? null : (
                              <>
                                {!c.codeVerified ? (
                                  <button
                                    className="zs-pill no"
                                    title={t("This store's code was changed. Enter its new code above to use it again.")}
                                    onClick={() => {
                                      setDomain(c.sourceShop);
                                      setCode("");
                                      codeRef.current?.focus();
                                    }}
                                  >
                                    <KeyRound size={11} /> {t("Code changed — enter new code")}
                                  </button>
                                ) : c.authorized ? (
                                  <span className="zs-pill ok">
                                    <CheckCircle2 size={12} /> {t("Authorized")}
                                  </span>
                                ) : (
                                  <button
                                    className="zs-pill no"
                                    onClick={() => {
                                      const fd = new FormData();
                                      fd.append("intent", "recheck");
                                      fd.append("sourceShop", c.sourceShop);
                                      recheckFetcher.submit(fd, {
                                        method: "post",
                                      });
                                    }}
                                  >
                                    <Link2 size={11} /> {t("App not installed there — install")}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="zs-remove"
                                  title={t("Disconnect this store")}
                                  aria-label={t("Disconnect this store")}
                                  onClick={() => setConfirmRemove(c.sourceShop)}
                                >
                                  <Trash2 size={15} />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {confirmRemove && (
                    <ConfirmPanel
                      key={confirmRemove}
                      title={t("Disconnect {shop}?", { shop: confirmRemove })}
                      cancel={t("Keep it connected")}
                      confirm={disconnectFetcher.state !== "idle" ? t("Disconnecting…") : t("Yes, disconnect")}
                      busy={disconnectFetcher.state !== "idle"}
                      error={disconnectFetcher.state === "idle" ? disconnectFetcher.data?.error : null}
                      onCancel={() => setConfirmRemove(null)}
                      onConfirm={() => doDisconnect(confirmRemove)}
                    >
                      <ul>
                        <li>{t("Its automatic sync into this store is deleted, and instant sync and live stock sync are turned off.")}</li>
                        <li>{t("A copy that is running from it is stopped.")}</li>
                        <li>{t("Nothing already copied into this store is removed.")}</li>
                        <li>{t("To connect it again you need its connection code.")}</li>
                      </ul>
                    </ConfirmPanel>
                  )}
                </>
              )}
            </div>

            {/* Step 2 */}
            <div
              className="zs-card zs-reveal zs-d2"
              id="choose"
              data-nav-anchors="copy-catalog copy-content copy-customers copy-setup"
            >
              <div className="zs-card-head">
                <span className="zs-step-num">2</span>
                <h3>{t("Choose what to migrate")}</h3>
              </div>
              <div className="zs-types">
                {ALL_TYPES.map((ty) => {
                  const locked = !allowedTypes.includes(ty.id);
                  const on = picked.includes(ty.id);
                  const left = remaining[ty.id] ?? 0;
                  const lim = limits[ty.id] ?? 0;
                  // Not on this plan: the tile is the way to the plans.
                  if (locked) {
                    return (
                      <RouterLink key={ty.id} to="/app/plan" className="zs-type-chk locked">
                        <div className="ico">{ty.icon}</div>
                        <div>
                          <div className="nm">{t(ty.name)}</div>
                          <div className="lk">{t("Upgrade")} →</div>
                        </div>
                      </RouterLink>
                    );
                  }
                  return (
                    <button
                      type="button"
                      key={ty.id}
                      className={`zs-type-chk ${on ? "on" : ""}`}
                      aria-pressed={on}
                      onClick={() => toggleType(ty.id)}
                    >
                      <div className="ico">{ty.icon}</div>
                      <div>
                        <div className="nm">{t(ty.name)}</div>
                        {allowsOverage ? (
                          <div
                            className="lk"
                            style={{ color: "var(--zs-sage-deep)" }}
                          >
                            {t("{n} /mo · +overage", { n: lim })}
                          </div>
                        ) : (
                          <div
                            className="lk"
                            style={{ color: "var(--zs-muted)" }}
                          >
                            {t("{left}/{limit} left", { left, limit: lim })}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
              {picked.includes("orders") && (
                <div className="zs-note" style={{ marginTop: 14 }}>
                  <AlertCircle size={16} />
                  <span>
                    {t("The {history} is copied, oldest first, with each order's original date — your plan's order allowance caps how many are migrated. The source store must have accepted ZS Store Sync & Backup's latest permissions; until then Shopify shows only the last 60 days and the log says so. Orders are copied as fulfilled, with their items, customer, taxes, shipping, discounts, payments and refunds; no emails are sent and stock is not changed.", {
                      history: <b>{t("full order history")}</b>,
                    })}
                  </span>
                </div>
              )}
            </div>

            {/* Step 3 */}
            <div className="zs-card zs-reveal zs-d3" id="run">
              <div className="zs-card-head">
                <span className="zs-step-num">3</span>
                <h3>{t("Run the migration")}</h3>
              </div>
              <p className="zs-sec-sub" style={{ margin: "0 0 4px" }}>
                {selectedSource
                  ? t("Copying from {shop} → this store.", { shop: selectedSource })
                  : authedConns.length > 0
                    ? t("Select a source store above first.")
                    : t("Connect and authorize a source store above first.")}
              </p>

              <runFetcher.Form method="post">
                <input type="hidden" name="intent" value="migrate" />
                <input type="hidden" name="sourceShop" value={selectedSource} />
                <input type="hidden" name="types" value={picked.join(",")} />
                {picked.includes("products") && <ProductFilterFields key={selectedSource || ""} sourceShop={selectedSource} />}
                <NewTypeNotes picked={picked} />
                <p style={{ margin: "8px 0", fontSize: 12.5, color: "#706455" }}>
                  <ListChecks size={13} style={{ verticalAlign: "-2px" }} />{" "}
                  {t("Some settings can't be copied by any app (payments, checkout, taxes, notifications, domains, staff). {link} lists them with links to this store's settings.", {
                    link: <RouterLink to="/app/manual-steps">{t("Manual steps")}</RouterLink>,
                  })}
                </p>
                <button
                  className="zs-btn"
                  disabled={!selectedSource || picked.length === 0 || running}
                  style={{ marginTop: 12 }}
                >
                  {running ? (
                    <>
                      <Loader2 size={15} className="zs-spin" /> {t("Migrating…")}
                    </>
                  ) : (
                    <>
                      <ArrowLeftRight size={15} /> {t("Run Migration")}
                    </>
                  )}
                </button>
              </runFetcher.Form>

              {run.other && !jobRunning && (
                <div className="zs-banner info">
                  <Loader2 size={16} />
                  <span>
                    {run.other === "sync"
                      ? t("A sync is running right now. A migration can start when it has finished; follow it in {history}.", { history: <RouterLink to="/app/history">{t("History")}</RouterLink> })
                      : t("Another run is in progress. A migration can start when it has finished; follow it in {history}.", { history: <RouterLink to="/app/history">{t("History")}</RouterLink> })}
                  </span>
                </div>
              )}

              {result?.error && (
                <div className="zs-banner err" role="alert">
                  <AlertCircle size={16} /> {t(
                    result.error,
                    result.errorTypes
                      ? { ...result.errorVars, types: result.errorTypes.map(typeName).join(", ") }
                      : result.errorVars,
                  )}
                </div>
              )}

              {result?.started && result.blocked?.length > 0 && (
                <div className="zs-banner info">
                  <AlertCircle size={16} />{" "}
                  {t("Not included in this run (plan or monthly limit): {types}.", {
                    types: result.blocked.map(typeName).join(", "),
                  })}
                </div>
              )}

              {jobRunning && (
                <>
                  <div className="zs-banner info">
                    <Loader2 size={16} className="zs-spin" />
                    <span>
                      {t("Migration running in the background — live progress below. You can leave this page; the run continues and appears in {history}.", {
                        history: <b>{t("History")}</b>,
                      })}
                    </span>
                  </div>
                  <StopRunButton jobId={activeJobId} />
                  {job?.id === activeJobId && job.logs?.length > 0 && (
                    <FollowLog lines={job.logs} />
                  )}
                </>
              )}

              {job?.finished && job.id === activeJobId && (
                <>
                  {job.status === "failed" ? (
                    <div className="zs-banner err">
                      <AlertCircle size={16} /> {t("Migration failed")}
                      {job.error ? ` — ${tStatus(t, job.error)}` : "."}
                    </div>
                  ) : (
                    <div className={`zs-banner ${runTone(job.status)}`} role="status">
                      {runTone(job.status) === "warn" ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
                      <span>
                        {job.status === "stopped"
                          ? t("Migration stopped — {summary}", { summary: job.summary })
                          : t("Migration finished — {summary}", { summary: job.summary })}
                        {job.status === "partial" && (
                          <>
                            {" · "}
                            {t("{n} items failed. {link} lists each one and why.", {
                              n: job.failed,
                              link: <RouterLink to="/app/history">{t("History")}</RouterLink>,
                            })}
                          </>
                        )}
                      </span>
                    </div>
                  )}
                  <div className="zs-result">
                    <div className="box">
                      <div className="v">{job.created}</div>
                      <div className="l">{t("Created")}</div>
                    </div>
                    <div className="box">
                      <div className="v">{job.updated ?? 0}</div>
                      <div className="l">{t("Updated")}</div>
                    </div>
                    <div className="box">
                      <div className="v">{job.skipped}</div>
                      <div className="l">{t("Skipped")}</div>
                    </div>
                    <div className="box">
                      <div className="v">{job.failed}</div>
                      <div className="l">{t("Failed")}</div>
                    </div>
                    <div className="box">
                      <div className="v">{job.total}</div>
                      <div className="l">{t("Total")}</div>
                    </div>
                  </div>
                  {job.logs?.length > 0 && (
                    <div className="zs-log">
                      {job.logs.map((l, i) => (
                        <div key={i}>{l}</div>
                      ))}
                    </div>
                  )}
                  <div style={{ marginTop: 14 }}>
                    <RouterLink
                      to="/app/history"
                      className="zs-btn zs-btn-ghost"
                    >
                      {t("View migration history")} →
                    </RouterLink>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </s-page>
  );
}
export const headers = (headersArgs) => boundary.headers(headersArgs);
