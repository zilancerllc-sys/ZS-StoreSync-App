import { Suspense, useEffect, useRef, useState } from "react";
import { getUsage } from "../credits.server";
import { Await, Outlet, useLoaderData, useLocation, useRouteError, useRouteLoaderData } from "react-router";
import { NETWORK_ERROR_TEXT, isNetworkError } from "../network-safe.js";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import { syncAffiliate } from "../lib/affiliate.server";
import { isOwnerShop } from "../lib/owner.server";
import prisma from "../db.server";
import { chatIdentity } from "../lib/chat-identity.server";
import { I18nProvider, useLocale, useT } from "../i18n";
import { messagesFor, resolveLocale } from "../i18n/messages.server";

import SetupBar from "../components/SetupBar.jsx";
import SetupStatus from "../components/SetupStatus.jsx";
import AppSidebar, { SIDEBAR_STYLES, activeItemFor } from "../components/AppSidebar.jsx";
import { setupStatus } from "../lib/setup-status.server";

// The pages' own fonts (see --zs-font-display in each page). An @import inside
// a page's <style> block is ignored once any rule comes before it, so the
// pages were showing their fallbacks.
export const links = () => [
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
  {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,400;0,9..144,600;0,9..144,700;1,9..144,500&family=Hanken+Grotesk:wght@400;500;600;700&display=swap",
  },
];

// Runs fn once the page has loaded and the browser has a quiet moment, so a
// third-party script never competes with the page's first paint, hydration or a
// merchant's first clicks. Returns a cancel function for an effect's cleanup.
function whenPageIdle(fn, delay = 0) {
  let cancelled = false;
  let timer = null;
  let idle = null;
  const go = () => { if (!cancelled) fn(); };
  const run = () => {
    timer = setTimeout(() => {
      if (window.requestIdleCallback) idle = window.requestIdleCallback(go, { timeout: 3000 });
      else go();
    }, delay);
  };
  if (document.readyState === "complete") run();
  else window.addEventListener("load", run, { once: true });
  return () => {
    cancelled = true;
    clearTimeout(timer);
    window.removeEventListener("load", run);
    if (idle != null && window.cancelIdleCallback) window.cancelIdleCallback(idle);
  };
}

// Zilancer's own live chat, owner 2026-11-23: one conversation per store that
// never ends, and no email form -- the signed token from the loader
// (lib/chat-identity.server.js) says who the merchant is. Tawk.to was removed on
// the owner's word. Loaded on idle so it never slows the admin.
// support.zilancer.com, never affiliate.zilancer.com: ad blockers block hosts
// named "affiliate.*" when requested from other sites.
const ZCHAT_SRC = "https://support.zilancer.com/support/widget.js";
// ZS Store Sync & Backup's brand colour (white text on it reads well).
const ZCHAT_COLOR = "#b05e1e";
function loadZilancerChat(token) {
  if (document.getElementById("zilancer-chat-script")) return;
  const s = document.createElement("script");
  s.id = "zilancer-chat-script";
  s.src = ZCHAT_SRC;
  s.defer = true;
  s.setAttribute("data-app", "zs-store-sync");
  s.setAttribute("data-identity", token);
  s.setAttribute("data-color", ZCHAT_COLOR);
  s.onerror = () => s.remove();
  document.head.appendChild(s);
}

// eslint-disable-next-line react/prop-types
function SupportChat({ tokenP }) {
  // The loader data (and so tokenP) is new after every revalidation; keyed on it,
  // the effect would be cancelled before the idle moment ever came. Read the
  // latest value from a ref and run once.
  const latest = useRef(tokenP);
  latest.current = tokenP;
  useEffect(() => whenPageIdle(() => {
    Promise.resolve(latest.current)
      .catch(() => null)
      .then((token) => { if (token) loadZilancerChat(token); });
  }, 1500), []);
  return null;
}

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);

  // Affiliate commissions: report this shop's subscriptions if it was referred.
  // Fire-and-forget and self-throttled — never slows or breaks the page load.
  void syncAffiliate({ admin, shop: session.shop, request });

  // Shopify opens embedded apps with ?locale=<admin language>.
  const locale = resolveLocale(new URL(request.url).searchParams.get("locale"));

  // For the support chat: the install email and the plan.
  // getUsage is the plan every page enforces: it applies a scheduled
  // downgrade whose date has passed, a frozen subscription and the owner's
  // complimentary Pro, which the raw subscription row doesn't.
  const [contact, usage] = await Promise.all([
    prisma.merchantContact.findUnique({ where: { shop: session.shop }, select: { email: true } }).catch(() => null),
    getUsage(session.shop).catch(() => null),
  ]);

  // Not awaited: the page renders at once, the setup bar fills in after.
  const setupP = setupStatus(session.shop).catch(() => null);
  const plan = usage?.plan || null;
  // Own live chat identity: not awaited either (null = no chat).
  const chatTokenP = chatIdentity({ admin, shop: session.shop, email: contact?.email || null, plan, setupP });

  return {
    chatToken: chatTokenP,
    setup: setupP,
    apiKey: process.env.SHOPIFY_API_KEY || "",
    shop: session.shop,
    supportEmail: contact?.email || null,
    plan,
    isOwner: isOwnerShop(session.shop),
    locale,
    // Whether this load carried ?locale; see App below.
    localeFromUrl: new URL(request.url).searchParams.has("locale"),
    messages: messagesFor(locale),
  };
};

// Only the admin's first load carries ?locale; in-app navigation and form
// submissions don't. This loader re-runs only when it has one, or after a plan
// change on /app/plan (so the sidebar's plan badge isn't stale). A run without
// ?locale would say "en", so App keeps the language from the load that had it.
export function shouldRevalidate({ nextUrl, formMethod, formAction, defaultShouldRevalidate }) {
  if (nextUrl.searchParams.has("locale")) return defaultShouldRevalidate;
  if (formMethod && formMethod.toUpperCase() !== "GET" && formAction) {
    try {
      if (new URL(formAction, nextUrl).pathname === "/app/plan") return true;
    } catch {
      /* not a URL we know */
    }
  }
  return false;
}

export default function App() {
  const { apiKey, shop, supportEmail, plan, isOwner, locale, messages, localeFromUrl, setup, chatToken } = useLoaderData();
  // Language: from the load that carried ?locale; a revalidation without it
  // (after a plan change) must not switch the app back to English.
  const [lang, setLang] = useState({ locale, messages });
  useEffect(() => {
    if (localeFromUrl) setLang({ locale, messages });
  }, [localeFromUrl, locale, messages]);

  return (
    <I18nProvider locale={lang.locale} messages={lang.messages}>
      <AppShell apiKey={apiKey} shop={shop} supportEmail={supportEmail} plan={plan} isOwner={isOwner} setup={setup} chatToken={chatToken} />
    </I18nProvider>
  );
}

function AppShell({ apiKey, shop, supportEmail, plan, isOwner, setup, chatToken }) {
  const t = useT();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const locale = useLocale();
  // Screen readers and hyphenation follow the page's language.
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // The drawer (narrow screens) closes on navigation and on Escape.
  useEffect(() => setMenuOpen(false), [location.pathname, location.search, location.hash]);
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (e) => e.key === "Escape" && setMenuOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  // Sidebar section links (/app/sync#automatic-sync, /app/migrate#copy-catalog):
  // scroll to the section once it is on the page (it may still be loading). A
  // section can answer for several links with data-nav-anchors="a b".
  useEffect(() => {
    const id = location.hash.replace(/^#/, "");
    if (!id || !/^[\w-]+$/.test(id)) return undefined;
    let tries = 0;
    const timer = setInterval(() => {
      const el = document.getElementById(id) || document.querySelector(`[data-nav-anchors~="${id}"]`);
      if (el || ++tries > 30) {
        clearInterval(timer);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }, 80);
    return () => clearInterval(timer);
  }, [location.key, location.hash]);

  const current = activeItemFor(location.pathname, location.search, location.hash);
  const currentLabel = current ? current.rawLabel || t(current.label) : "";
  // The owner dashboard is a full-width page of its own: no sidebar (or its
  // Menu bar) and no free-setup banner there; every other page keeps them.
  const bare = /^\/app\/stores\/?$/.test(location.pathname);

  // v2's AppProvider takes only children and apiKey, and always injects App
  // Bridge — the `embedded` prop it used to need is gone.
  return (
    <AppProvider apiKey={apiKey}>
      <SupportChat tokenP={chatToken} />
      <s-app-nav>
        <s-link href="/app">{t("Dashboard")}</s-link>
        <s-link href="/app/start">{t("Get Started")}</s-link>
        <s-link href="/app/migrate">{t("New Migration")}</s-link>
        <s-link href="/app/sync">{t("Sync Changes")}</s-link>
        <s-link href="/app/backups">{t("Backups")}</s-link>
        <s-link href="/app/rules">{t("Price & stock rules")}</s-link>
        <s-link href="/app/theme-guide">{t("Copy your theme")}</s-link>
        <s-link href="/app/manual-steps">{t("Manual steps")}</s-link>
        <s-link href="/app/preview">{t("Preview")}</s-link>
        <s-link href="/app/history">{t("History")}</s-link>
        <s-link href="/app/plan">{t("Plans")}</s-link>
        <s-link href="/app/settings">{t("Settings")}</s-link>
        {isOwner && <s-link href="/app/stores">Owner dashboard</s-link>}
      </s-app-nav>
      {/* Every page sits right of the app's own sidebar (like ZS B2B Gateway). */}
      <style dangerouslySetInnerHTML={{ __html: SIDEBAR_STYLES }} />
      <div className="zs-shell">
        {!bare && (
          <>
            <AppSidebar
              isOwner={isOwner}
              plan={plan}
              shop={shop}
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
            />
            <button
              type="button"
              className={"zs-nav-backdrop" + (menuOpen ? " is-open" : "")}
              aria-hidden="true"
              tabIndex={-1}
              onClick={() => setMenuOpen(false)}
            />
          </>
        )}
        <div className="zs-shell-main">
          {!bare && <div className="zs-menu-bar">
            <button
              type="button"
              className="zs-menu-btn"
              aria-controls="zs-app-nav"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
              {t("Menu")}
            </button>
            <span className="zs-menu-title">{currentLabel}</span>
          </div>}
          {/* Home makes the same offer in its own setup and help blocks. */}
          {!bare && !/^\/app\/?$/.test(location.pathname) && <SetupBar appName="ZS Store Sync & Backup" shop={shop} email={supportEmail} />}
          <Suspense fallback={null}>
            <Await resolve={setup} errorElement={null}>
              {(status) => <SetupStatus status={status} />}
            </Await>
          </Suspense>
          <Outlet />
        </div>
      </div>
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their
// headers are included in the response — boundary.error handles those and
// rethrows anything else. Everything else (a dropped connection, a bug) gets a
// plain message and a Retry button instead of React Router's stack-trace page.
export function ErrorBoundary() {
  const error = useRouteError();
  try {
    return boundary.error(error);
  } catch {
    return <AppErrorPage error={error} />;
  }
}

const ERROR_PAGE_STYLES = `
  .zs-error-page{max-width:560px;margin:48px auto;padding:28px;border:1px solid #e6dcd2;border-radius:14px;background:#fff;font-family:Inter,system-ui,-apple-system,sans-serif;color:#2b2420;}
  .zs-error-page h1{font-size:19px;margin:0 0 8px;}
  .zs-error-page p{font-size:14px;line-height:1.55;margin:0 0 18px;color:#5b5049;}
  .zs-error-page button{background:#b05e1e;color:#fff;border:0;border-radius:9px;padding:9px 18px;font-size:14px;font-weight:600;cursor:pointer;}
`;

// eslint-disable-next-line react/prop-types
function AppErrorPage({ error }) {
  // The layout loader's dictionary, when it loaded before the error.
  const data = useRouteLoaderData("routes/app");
  const offline = isNetworkError(error);
  return (
    <I18nProvider locale={data?.locale || "en"} messages={data?.messages || {}}>
      <AppErrorBody offline={offline} />
    </I18nProvider>
  );
}

// eslint-disable-next-line react/prop-types
function AppErrorBody({ offline }) {
  const t = useT();
  return (
    <div className="zs-error-page" role="alert">
      <style dangerouslySetInnerHTML={{ __html: ERROR_PAGE_STYLES }} />
      <h1>{t("Something went wrong")}</h1>
      <p>
        {offline
          ? t(NETWORK_ERROR_TEXT)
          : t("This page couldn't load. Your stores and running copies are not affected. Try again, and if it keeps happening, contact support.")}
      </p>
      <button type="button" onClick={() => window.location.reload()}>
        {t("Retry")}
      </button>
    </div>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
