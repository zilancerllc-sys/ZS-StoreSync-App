import { networkSafeAction } from "../network-safe.js";
import { useState, useEffect, useRef } from "react";
import { useLoaderData, useFetcher, useRevalidator, Link as RouterLink } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getUsage, filterAllowedTypes } from "../credits.server";
import { getVerifiedConnection, listConnections } from "../connection.server";
import { startMigrationJob, getActiveJob } from "../jobs.server";
import {
  listSchedules,
  upsertSchedule,
  deleteSchedule,
} from "../schedules.server";
// Client-safe: the component below renders cadence labels, and React Router
// only strips server imports that stay inside loader/action.
import {
  planAllowsSchedule,
  planAllowsFrequency,
  SCHEDULE_FREQUENCIES,
  FREQUENCY_LABEL,
  normalizeNotifyEmail,
} from "../schedule-config";
import { brandStyles } from "./zs-styles.js";
import { useT } from "../i18n";
import { ProductFilterFields, NewTypeNotes, OverwriteNote } from "../components/ProductFilterFields";
import { setInstantSync } from "../instant-sync.server";
import { StopRunButton } from "../components/StopRunButton";
import ConfirmPanel from "../components/ConfirmPanel";
import { runInProgress, runTone } from "../lib/admin-ui.js";
import { planHas } from "../lib/plan-features.js";
import { productFilterFromForm } from "../lib/product-filter";
import { tStatus } from "../lib/status-text.js";
import { pickedForSource, frequencyForSchedule } from "../lib/sync-schedule-ui.js";
import {
  Zap,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Clock,
  Lock,
  Trash2,
} from "lucide-react";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  // only code-verified, still-authorized pairings can be used as a sync source
  const connections = (await listConnections(shop))
    .filter((c) => c.authorized && c.codeVerified)
    .sort((a, b) => (b.lastUsedAt?.getTime() ?? 0) - (a.lastUsedAt?.getTime() ?? 0));
  const usage = await getUsage(shop);
  const schedules = await listSchedules(shop);
  const run = runInProgress(await getActiveJob(shop), "sync");
  return {
    run,
    connections: connections.map((c) => ({
      sourceShop: c.sourceShop,
      lastUsedAt: c.lastUsedAt,
    })),
    allowedTypes: usage.allowedTypes,
    limits: usage.limits,
    remaining: usage.remaining,
    allowsOverage: usage.allowsOverage,
    plan: usage.plan,
    // Instant sync is a paid feature: on a plan without it, it is off whatever
    // the row says (a plan drop also clears the flag, see credits.server.js).
    instantSources: planAllowsSchedule(usage.plan)
      ? connections.filter((c) => c.instantSync).map((c) => c.sourceShop)
      : [],
    canSchedule: planAllowsSchedule(usage.plan),
    allowedFrequencies: SCHEDULE_FREQUENCIES[usage.plan] || [],
    // Schedules whose pairing is gone (the source store revoked it or changed
    // its code). They can't run; the Sync page says why and lets the
    // merchant remove them.
    orphanSchedules: schedules
      .filter((s) => !connections.some((c) => c.sourceShop === s.sourceShop))
      .map((s) => ({ sourceShop: s.sourceShop, lastError: s.lastError })),
    schedules: schedules.map((s) => ({
      sourceShop: s.sourceShop,
      dataTypes: s.dataTypes ? s.dataTypes.split(",") : [],
      frequency: s.frequency,
      hourUtc: s.hourUtc,
      dayOfWeek: s.dayOfWeek,
      enabled: s.enabled,
      lastError: s.lastError,
      notify: s.notify,
      notifyEmail: s.notifyEmail,
      // Formatted server-side: rendering a date during render would differ
      // between SSR and the browser and break hydration on this route.
      nextRunLabel: new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      }).format(s.nextRunAt),
      lastRunLabel: s.lastRunAt
        ? new Intl.DateTimeFormat("en-US", {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: "UTC",
          }).format(s.lastRunAt)
        : null,
    })),
  };
};

const Q_SHOP_EMAIL = `#graphql
  { shop { email } }`;

// Scheduled-run mail goes to whatever address is saved here, so a store could
// point it at strangers' inboxes. Format and length (254) are checked by
// normalizeNotifyEmail; on top of that a store may switch to a NEW address
// (not its own contact email or one already on its schedules) only a few
// times a day. Held in memory per machine, like the connection-code limits.
const NEW_EMAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_NEW_EMAILS = 3;
const newEmailChanges = new Map(); // shop → timestamps

async function isKnownAddress(shop, email) {
  const [contact, saved] = await Promise.all([
    db.merchantContact.findUnique({ where: { shop }, select: { email: true } }),
    db.syncSchedule.findFirst({
      where: { ownerShop: shop, notifyEmail: email },
      select: { id: true },
    }),
  ]);
  return Boolean(saved) || contact?.email?.trim().toLowerCase() === email;
}

function takeNewEmailSlot(shop, now = Date.now()) {
  const list = (newEmailChanges.get(shop) || []).filter(
    (t) => now - t < NEW_EMAIL_WINDOW_MS,
  );
  if (list.length >= MAX_NEW_EMAILS) {
    newEmailChanges.set(shop, list);
    return false;
  }
  newEmailChanges.set(shop, [...list, now]);
  return true;
}

// A dropped connection shows an inline error on the card, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent") || "run");
  const sourceShop = String(form.get("sourceShop") || "").trim();
  const types = String(form.get("types") || "").split(",").filter(Boolean);

  // ── Instant sync: on or off for one source ─────────────────
  if (intent === "instant") {
    const conn = await getVerifiedConnection(shop, sourceShop);
    if (!conn) return { ok: false, error: "That store pairing isn't verified." };
    const refused = await setInstantSync(shop, sourceShop, form.get("enabled") === "true");
    return refused ? { ok: false, ...refused } : { ok: true };
  }

  // ── Automatic sync: save or remove the schedule ───────────────────────────
  if (intent === "schedule" || intent === "unschedule") {
    // Removing this store's own schedule is always allowed, even when the
    // pairing is gone (deleteSchedule is scoped to this owner).
    if (intent === "unschedule") {
      await deleteSchedule(shop, sourceShop);
      return { ok: true, scheduleRemoved: true };
    }

    const conn = await getVerifiedConnection(shop, sourceShop);
    if (!conn) return { ok: false, error: "That store pairing isn't verified." };

    const usage = await getUsage(shop);
    const frequency = String(form.get("frequency") || "");
    if (!planAllowsSchedule(usage.plan)) {
      return {
        ok: false,
        error: "Automatic sync isn't included on the Free plan. Upgrade to schedule syncs.",
      };
    }
    if (!planAllowsFrequency(usage.plan, frequency)) {
      return {
        ok: false,
        error: "The {plan} plan doesn't include {frequency} syncs.",
        errorVars: {
          plan: usage.plan[0].toUpperCase() + usage.plan.slice(1),
          frequency: FREQUENCY_LABEL[frequency] || frequency,
        },
        translateVars: ["plan", "frequency"],
      };
    }
    const { allowed } = await filterAllowedTypes(shop, types);
    if (allowed.length === 0)
      return { ok: false, error: "Pick at least one data type your plan includes." };

    const notify = form.get("notify") === "on";

    // Whatever the merchant typed wins; otherwise seed from the store's own
    // contact address so notifications work without them filling anything in.
    const typed = String(form.get("notifyEmail") || "").trim();
    let notifyEmail = null;
    if (notify) {
      if (typed) {
        notifyEmail = normalizeNotifyEmail(typed);
        // Reject rather than store junk: an unusable address means the merchant
        // silently gets no mail and never finds out why.
        if (!notifyEmail) {
          return {
            ok: false,
            error: "\"{email}\" isn't a valid email address.",
            errorVars: { email: typed.slice(0, 80) },
          };
        }
        if (!(await isKnownAddress(shop, notifyEmail)) && !takeNewEmailSlot(shop)) {
          return {
            ok: false,
            error:
              "You've changed the notification email several times today. Try again tomorrow, or use your store's contact email.",
          };
        }
      } else {
        try {
          const res = await admin.graphql(Q_SHOP_EMAIL);
          notifyEmail = normalizeNotifyEmail(
            (await res.json())?.data?.shop?.email,
          );
        } catch {
          // Not worth failing the save over — the schedule still runs, silently.
        }
        if (!notifyEmail) {
          return {
            ok: false,
            error:
              "We couldn't read your store's contact email. Enter the address to notify.",
          };
        }
      }
    }

    await upsertSchedule({
      ownerShop: shop,
      sourceShop,
      dataTypes: allowed,
      frequency,
      hourUtc: Math.min(23, Math.max(0, Number(form.get("hourUtc")) || 0)),
      dayOfWeek: Math.min(6, Math.max(0, Number(form.get("dayOfWeek")) || 0)),
      notify,
      notifyEmail,
    });
    return { ok: true, scheduleSaved: true };
  }

  if (!sourceShop || types.length === 0)
    return { ok: false, error: "Pick a source and data types." };

  // SECURITY: same rule as Migrate — only sources paired with this store via
  // a valid connection code can be read. Without this, any merchant could
  // pull data from any store that has the app installed.
  const conn = await getVerifiedConnection(shop, sourceShop);
  if (!conn) {
    return {
      ok: false,
      error:
        "This source store isn't verified for your store. Connect it with its connection code on the Migrate page first.",
    };
  }

  const { allowed } = await filterAllowedTypes(shop, types);
  if (allowed.length === 0)
    return { ok: false, error: "Your plan doesn't include these types." };

  // Per-type limits from the shop's plan + window usage
  const usage = await getUsage(shop);
  const planLimits = usage.limits;
  const usedSoFar = usage.usage;
  const allowsOverage = usage.allowsOverage;

  // An exhausted type is NOT a reason to refuse a sync: updating existing
  // items costs no quota, and the engine withholds creates past the limit
  // (canCreate). Refusing here blocked free updates for the rest of the month.
  const migrateLimits = {};
  for (const t of allowed) {
    const rem = Math.max((planLimits[t] || 0) - (usedSoFar[t] || 0), 0);
    migrateLimits[t] = allowsOverage ? Infinity : rem;
  }

  const srcSession = await db.session.findFirst({
    where: { shop: sourceShop, isOnline: false },
  });
  if (!srcSession?.accessToken)
    return { ok: false, error: "Source not authorized." };

  // one job at a time per shop
  const active = await getActiveJob(shop);
  if (active) {
    return {
      ok: false,
      error:
        "A migration or sync is already running for this store. Wait for it to finish (see History).",
    };
  }

  // Sync uses the same engine — duplicates are detected live against the
  // target, so items that already exist are skipped and only NEW items get
  // created. Runs as a background job; the client polls /app/jobs/:id.
  const jobId = await startMigrationJob({
    shop,
    sourceShop,
    mode: "sync",
    types: allowed,
    limits: migrateLimits,
    productFilter: productFilterFromForm(form),
  });
  // null = the database rejected a second concurrent run (see app.migrate.jsx).
  if (!jobId) {
    return {
      ok: false,
      error:
        "A migration or sync is already running for this store. Wait for it to finish (see History).",
    };
  }

  return { ok: true, started: true, jobId };
};

const pageStyles = `
  .zs-root{--zs-font-display:"Fraunces",serif;--zs-font-body:"Hanken Grotesk",sans-serif;--zs-r-sm:10px;--zs-r-md:14px;--zs-r-lg:20px;--zs-shadow-sm:0 1px 2px rgba(58,49,40,.04),0 2px 8px rgba(58,49,40,.05);--zs-shadow-clay:0 10px 30px rgba(169,139,118,.28);font-family:var(--zs-font-body);color:var(--zs-dark);}
  .zs-section-wrap{width:100vw;position:relative;left:50%;right:50%;margin-left:-50vw;margin-right:-50vw;padding:1.5rem;box-sizing:border-box;}
  .zs-wrap{max-width:1400px;margin:0 auto;}
  .zs-eyebrow{font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:var(--zs-clay);margin-bottom:6px;}
  .zs-title{font-family:var(--zs-font-display);font-size:22px;font-weight:600;margin:0 0 4px;}
  .zs-sub{font-size:13px;color:var(--zs-muted);margin:0 0 18px;line-height:1.5;}
  .zs-card{background:var(--zs-white);border:1px solid var(--zs-border);border-radius:var(--zs-r-lg);padding:1.6rem;box-shadow:var(--zs-shadow-sm);}
  .zs-select{padding:12px 14px;border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);font-size:14px;font-family:inherit;background:var(--zs-cream-soft);min-width:260px;color:var(--zs-dark);}
  .zs-chk-row{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;}
  .zs-chk{font-size:13px;font-weight:600;padding:8px 14px;border:1px solid var(--zs-border);border-radius:20px;cursor:pointer;user-select:none;transition:all .15s;background:none;font-family:inherit;color:inherit;}
  .zs-chk.on{background:var(--zs-clay-soft);border-color:var(--zs-clay);color:var(--zs-clay-deep);}
  .zs-chk.lock{display:inline-flex;align-items:center;gap:5px;border-style:dashed;color:var(--zs-clay-deep);text-decoration:none;}
  .zs-btn{background:var(--zs-clay);color:#fff;border:none;padding:12px 22px;border-radius:var(--zs-r-sm);font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:8px;box-shadow:var(--zs-shadow-clay);}
  .zs-btn:disabled{opacity:.5;cursor:not-allowed;}
  .zs-banner{display:flex;gap:9px;align-items:center;padding:13px 15px;border-radius:var(--zs-r-sm);font-size:13px;margin-top:14px;}
  .zs-banner.err{background:#fbeaea;color:#9a3412;border:1px solid #f3d2d2;}
  .zs-banner.warn{background:#fff6e5;color:#6b4a0d;border:1px solid #f0d199;}
  .zs-banner.info{background:var(--zs-cream-tint);color:var(--zs-clay-deep);border:1px solid var(--zs-border);}
  .zs-banner>svg{flex-shrink:0;}
  .zs-banner.ok{background:var(--zs-sage-soft);color:var(--zs-sage-deep);border:1px solid #d9e0c4;}
  .zs-log{margin-top:14px;background:var(--zs-dark);border-radius:var(--zs-r-md);padding:14px 16px;max-height:240px;overflow:auto;font-family:ui-monospace,monospace;font-size:12px;line-height:1.7;color:rgba(255,255,255,.8);}
  .zs-log div{white-space:pre-wrap;}
  .zs-spin{animation:zsRot 1s linear infinite;}@keyframes zsRot{to{transform:rotate(360deg);}}
  .zs-auto-head{display:flex;gap:12px;align-items:flex-start;margin-bottom:16px;}
  .zs-auto-ico{width:40px;height:40px;border-radius:11px;background:var(--zs-clay-soft);color:var(--zs-clay-deep);display:flex;align-items:center;justify-content:center;flex-shrink:0;}
  .zs-auto-head h3{font-family:var(--zs-font-display);font-size:17px;font-weight:600;margin:2px 0 3px;color:var(--zs-dark);}
  .zs-auto-head p{font-size:12.5px;color:var(--zs-muted);margin:0;line-height:1.55;max-width:560px;}
  .zs-locked{display:flex;gap:9px;align-items:flex-start;background:var(--zs-cream-tint);border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);padding:13px 15px;font-size:13px;color:var(--zs-clay-deep);line-height:1.55;}
  .zs-locked svg{flex-shrink:0;margin-top:2px;}
  .zs-locked a{color:var(--zs-clay-deep);font-weight:700;}
  .zs-sched-state{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border:1px solid var(--zs-border);border-left:3px solid var(--zs-sage-deep);border-radius:0 var(--zs-r-sm) var(--zs-r-sm) 0;padding:12px 14px;margin-bottom:14px;font-size:13px;color:var(--zs-dark);background:var(--zs-cream-soft);}
  .zs-sched-state.off{border-left-color:var(--zs-muted);}
  .zs-sched-meta{font-size:12px;color:var(--zs-muted);margin-top:3px;}
  .zs-btn-link{background:none;border:none;font-family:inherit;font-size:12.5px;font-weight:600;color:var(--zs-muted);cursor:pointer;display:inline-flex;align-items:center;gap:5px;padding:4px 0;}
  .zs-btn-link:hover{color:#9a3412;}
  .zs-sched-form{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;}
  .zs-field{display:flex;flex-direction:column;gap:5px;}
  .zs-field>span{font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--zs-muted);}
  .zs-field .zs-select{min-width:150px;}
  .zs-sched-hint{font-size:12px;color:var(--zs-muted);margin-top:11px;line-height:1.55;}
  .zs-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--zs-dark);cursor:pointer;padding-bottom:11px;}
  .zs-check input{width:16px;height:16px;accent-color:var(--zs-clay);cursor:pointer;}
  .zs-input{padding:12px 14px;border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);font-size:14px;font-family:inherit;color:var(--zs-dark);background:var(--zs-cream-soft);box-sizing:border-box;max-width:100%;}
  .zs-field input.zs-input{min-width:230px;flex:none;}
`;

const PLAN_NAME = { free: "Free", starter: "Starter", growth: "Growth", pro: "Pro" };

const TYPES = [
  { id: "products", name: "Products" },
  { id: "collections", name: "Collections" },
  { id: "pages", name: "Pages" },
  { id: "discounts", name: "Discounts" },
  { id: "files", name: "Files" },
  { id: "menus", name: "Menus" },
  { id: "redirects", name: "Redirects" },
  { id: "metaobjects", name: "Metaobjects" },
  { id: "blogPosts", name: "Blog Posts" },
  { id: "metafields", name: "Metafields" },
  { id: "inventory", name: "Stock levels" },
  { id: "translations", name: "Translations" },
  { id: "policies", name: "Store policies" },
];

export default function Sync() {
  const t = useT();
  const {
    connections, allowedTypes, remaining, limits, allowsOverage,
    plan, canSchedule, allowedFrequencies, schedules, instantSources,
    orphanSchedules, run,
  } = useLoaderData();
  const fetcher = useFetcher();
  const jobFetcher = useFetcher();
  // The poll timer outlives the render that created it, so it must read the
  // fetcher's state through a ref. Reading the captured `jobFetcher` froze it
  // at whatever state it had then — if that was "loading" (the post-action
  // revalidation of the previous job), a second run on the same page was
  // never polled and sat on its spinner forever.
  const jobFetcherRef = useRef(jobFetcher);
  jobFetcherRef.current = jobFetcher;
  const revalidator = useRevalidator();
  const [src, setSrc] = useState(connections[0]?.sourceShop || "");
  // A source with a schedule starts from the schedule's own data types, so
  // "Update schedule" (which sends these) doesn't silently narrow it.
  const [picked, setPicked] = useState(() =>
    pickedForSource(schedules, connections[0]?.sourceShop || "", allowedTypes),
  );
  // A sync that was already running when the page opened is picked up again.
  const [activeJobId, setActiveJobId] = useState(run.jobId);
  const data = fetcher.data;

  const job = jobFetcher.data?.job;
  const jobRunning =
    !!activeJobId && (!job || job.id !== activeJobId || !job.finished);
  const busy = fetcher.state !== "idle" || jobRunning;

  useEffect(() => {
    if (fetcher.data?.started && fetcher.data.jobId) {
      setActiveJobId(fetcher.data.jobId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data]);

  useEffect(() => {
    if (!activeJobId) return undefined;
    if (job?.id === activeJobId && job?.finished) {
      revalidator.revalidate();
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

  const toggle = (id) => {
    if (!allowedTypes.includes(id)) return;
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };

  return (
    <s-page heading={t("Sync Changes")} inlineSize="large">
      <style dangerouslySetInnerHTML={{ __html: brandStyles + pageStyles }} />
      <div className="zs-section-wrap">
        <div className="zs-root">
          <div className="zs-wrap">
            <div className="zs-eyebrow">{t("Delta Sync")}</div>
            <h2 className="zs-title">{t("Sync Changes")}</h2>
            <p className="zs-sub">
              {t("Already migrated before? Bring this store up to date with the source: new items are created, and items that already exist are updated to match — products, collections, pages, blog posts, redirects, store policies, shop metafields, stock levels and translations. Menus that exist on both stores get the source's links, and smart-collection rules are replaced by the source's. No items are deleted from this store.")}
            </p>

            {/* Answers the sidebar's sync links while their cards aren't shown. */}
            <div className="zs-card" data-nav-anchors="instant-sync automatic-sync">
              {connections.length === 0 ? (
                <div className="zs-banner err">
                  <AlertCircle size={16} />{" "}
                  <span>
                    {t("No store is connected to copy from yet.")}{" "}
                    <RouterLink to="/app/start">{t("Connect your stores in Get Started")}</RouterLink>
                  </span>
                </div>
              ) : (
                <fetcher.Form method="post">
                  <select
                    className="zs-select" name="sourceShop"
                    aria-label={t("Source store")}
                    value={src} onChange={(e) => {
                      setSrc(e.target.value);
                      setPicked(pickedForSource(schedules, e.target.value, allowedTypes));
                    }}
                  >
                    {connections.map((c) => (
                      <option key={c.sourceShop} value={c.sourceShop}>{c.sourceShop}</option>
                    ))}
                  </select>
                  <div className="zs-chk-row">
                    {TYPES.map((ty) => {
                      const locked = !allowedTypes.includes(ty.id);
                      const left = remaining[ty.id] ?? 0;
                      const lim = limits[ty.id] ?? 0;
                      if (locked) {
                        return (
                          <RouterLink key={ty.id} to="/app/plan" className="zs-chk lock">
                            <Lock size={12} /> {t(ty.name)} · {t("Upgrade")}
                          </RouterLink>
                        );
                      }
                      const meta = allowsOverage
                        ? ` · ${t("{n}/mo +overage", { n: lim })}`
                        : ` · ${left}/${lim}`;
                      return (
                        <button key={ty.id}
                          type="button"
                          className={`zs-chk ${picked.includes(ty.id) ? "on" : ""}`}
                          aria-pressed={picked.includes(ty.id)}
                          onClick={() => toggle(ty.id)}>
                          {t(ty.name)}{meta}
                        </button>
                      );
                    })}
                  </div>
                  <input type="hidden" name="types" value={picked.join(",")} />
                  {picked.includes("products") && <ProductFilterFields key={src} sourceShop={src} />}
                  <NewTypeNotes picked={picked} />
                  <OverwriteNote picked={picked} keepsBackups={planHas(plan, "backups")} />
                  <button className="zs-btn" disabled={busy || picked.length === 0}>
                    {busy ? (<><Loader2 size={15} className="zs-spin" /> {t("Syncing…")}</>) : (<><Zap size={15} /> {t("Sync Now")}</>)}
                  </button>
                </fetcher.Form>
              )}

              {run.other && !jobRunning && (
                <div className="zs-banner info">
                  <Loader2 size={16} />
                  <span>
                    {run.other === "migrate"
                      ? t("A migration is running right now. A sync can start when it has finished; follow it in {history}.", { history: <RouterLink to="/app/history">{t("History")}</RouterLink> })
                      : t("Another run is in progress. A sync can start when it has finished; follow it in {history}.", { history: <RouterLink to="/app/history">{t("History")}</RouterLink> })}
                  </span>
                </div>
              )}
              {data?.error && (
                <div className="zs-banner err" role="alert"><AlertCircle size={16} /> {t(data.error)}</div>
              )}
              {jobRunning && (
                <>
                  <div className="zs-banner ok" style={{ background: "var(--zs-cream-tint)", color: "var(--zs-clay-deep)", borderColor: "var(--zs-border)" }}>
                    <Loader2 size={16} className="zs-spin" /> {t("Sync running in the background — live progress below.")}
                  </div>
                  <StopRunButton jobId={activeJobId} />
                  {job?.id === activeJobId && job.logs?.length > 0 && (
                    <div className="zs-log">
                      {job.logs.map((l, i) => <div key={i}>{l}</div>)}
                    </div>
                  )}
                </>
              )}
              {job?.finished && job.id === activeJobId && (
                <>
                  {job.status === "failed" ? (
                    <div className="zs-banner err">
                      <AlertCircle size={16} /> {t("Sync failed")}{job.error ? ` — ${tStatus(t, job.error)}` : "."}
                    </div>
                  ) : (
                    <div className={`zs-banner ${runTone(job.status)}`} role="status">
                      {runTone(job.status) === "warn" ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
                      <span>
                        {job.status === "stopped" && `${t("Stopped")} — `}
                        {t("Synced — {created} new, {updated} updated, {skipped} already up to date.", {
                          created: job.created,
                          updated: job.updated ?? 0,
                          skipped: job.skipped,
                        })}
                        {job.status === "partial" && (
                          <>
                            {" "}
                            {t("{n} items failed. {link} lists each one and why.", {
                              n: job.failed,
                              link: <RouterLink to="/app/history">{t("History")}</RouterLink>,
                            })}
                          </>
                        )}
                      </span>
                    </div>
                  )}
                  {job.logs?.length > 0 && (
                    <div className="zs-log">
                      {job.logs.map((l, i) => <div key={i}>{l}</div>)}
                    </div>
                  )}
                </>
              )}
            </div>

            {connections.length > 0 && (
              <div className="zs-banner ok" style={{ background: "var(--zs-cream-tint)", color: "var(--zs-clay-deep)", borderColor: "var(--zs-border)", marginTop: 22 }}>
                <AlertCircle size={16} />
                <span>
                  {t("Prices can be marked up or down as they are copied, and stock can follow the source live: set it up in {link}.", {
                    link: <RouterLink to={`/app/rules?source=${encodeURIComponent(src)}`} style={{ color: "inherit", fontWeight: 700 }}>{t("Price & stock rules")}</RouterLink>,
                  })}
                  {plan !== "free" ? ` ${t("Before a sync changes existing products, collections or pages, they are backed up for 30 days; restore them from History.")}` : ""}
                </span>
              </div>
            )}
            {orphanSchedules.length > 0 && (
              <OrphanSchedules items={orphanSchedules} />
            )}
            {connections.length > 0 && (
              <InstantSyncCard key={`i-${src}`} src={src} canUse={canSchedule} on={instantSources.includes(src)} />
            )}
            <AutoSyncCard
              key={`a-${src}`}
              src={src}
              picked={picked}
              connections={connections}
              canSchedule={canSchedule}
              allowedFrequencies={allowedFrequencies}
              schedules={schedules}
              plan={plan}
            />
          </div>
        </div>
      </div>
    </s-page>
  );
}

// An action error: a translation key, optional values, and which of those
// values are English words that need translating too.
function tError(t, data) {
  if (!data?.errorVars) return t(data?.error || "");
  const vars = { ...data.errorVars };
  for (const k of data.translateVars || []) vars[k] = t(vars[k]);
  return t(data.error, vars);
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ─── Automatic sync ──────────────────────────────────────────────────────────
// Set once and the same delta sync runs on its own. Everything is re-checked at
// run time, so a downgrade or an unpaired store pauses the schedule instead of
// failing quietly.
// Schedules for stores that are no longer paired with this one.
function OrphanSchedules({ items }) {
  const t = useT();
  const fetcher = useFetcher();
  return (
    <div className="zs-card" style={{ marginTop: 22 }}>
      {items.map((s) => (
        <div key={s.sourceShop} className="zs-banner err" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <span style={{ display: "flex", gap: 9, alignItems: "flex-start" }}>
            <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              {t("Automatic sync from {shop} can't run.", { shop: s.sourceShop })}{" "}
              {s.lastError ? tStatus(t, s.lastError) : t("Reconnect the source store to let it run again.")}
            </span>
          </span>
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="unschedule" />
            <input type="hidden" name="sourceShop" value={s.sourceShop} />
            <button className="zs-btn-link" disabled={fetcher.state !== "idle"}>
              <Trash2 size={13} /> {t("Remove schedule")}
            </button>
          </fetcher.Form>
        </div>
      ))}
    </div>
  );
}

// Turning the schedule off deletes it, so it asks first.
function UnscheduleConfirm({ src, fetcher, onClose }) {
  const t = useT();
  const busy = fetcher.state !== "idle";
  return (
    <ConfirmPanel
      title={t("Turn off automatic sync from {shop}?", { shop: src })}
      cancel={t("Keep it on")}
      confirm={busy ? t("Turning off…") : t("Yes, turn it off")}
      busy={busy}
      error={!busy ? fetcher.data?.error : null}
      onCancel={onClose}
      onConfirm={() => fetcher.submit({ intent: "unschedule", sourceShop: src }, { method: "post" })}
    >
      <p>{t("The schedule is deleted, with its data types, time and email setting. Changes on the source store are no longer copied on their own. Nothing already copied is removed, and you can set up a new schedule any time.")}</p>
    </ConfirmPanel>
  );
}

function InstantSyncCard({ src, canUse, on }) {
  const t = useT();
  const fetcher = useFetcher();
  const error = fetcher.data?.error;
  return (
    <div className="zs-card" id="instant-sync" style={{ marginTop: 22 }}>
      <div className="zs-auto-head">
        <div className="zs-auto-ico">
          <Zap size={19} />
        </div>
        <div>
          <h3>{t("Instant sync")}</h3>
          <p>
            {t("Copy product changes from {shop} about a minute after they're saved. Covers product details, not stock levels or other data types, which stay on your schedule.", { shop: src })}
          </p>
        </div>
      </div>
      <p style={{ margin: "12px 0 0", fontSize: 13.5, display: "flex", alignItems: "center", gap: 7 }} role="status">
        <span
          aria-hidden="true"
          style={{ width: 9, height: 9, borderRadius: "50%", background: on ? "var(--zs-sage-deep, #4d6b3c)" : "#b8b0a8", flexShrink: 0 }}
        />
        <b>{on ? t("Instant sync is on.") : t("Instant sync is off.")}</b>
      </p>
      <fetcher.Form method="post" style={{ marginTop: 12 }}>
        <input type="hidden" name="intent" value="instant" />
        <input type="hidden" name="sourceShop" value={src} />
        <input type="hidden" name="enabled" value={on ? "false" : "true"} />
        <button
          className={on ? "zs-btn zs-btn-ghost" : "zs-btn"}
          disabled={fetcher.state !== "idle" || (!canUse && !on)}
        >
          {on ? t("Turn off instant sync") : t("Turn on instant sync")}
        </button>
      </fetcher.Form>
      {!canUse && <p style={{ fontSize: 12.5, margin: "8px 0 0" }}>{t("Instant sync needs a paid plan.")}</p>}
      {error && <div className="zs-banner err" style={{ marginTop: 10 }}>{t(error)}</div>}
    </div>
  );
}

function AutoSyncCard({
  src,
  picked,
  connections,
  canSchedule,
  allowedFrequencies,
  schedules,
  plan,
}) {
  const t = useT();
  const scheduleFetcher = useFetcher();
  const offFetcher = useFetcher();
  const [askOff, setAskOff] = useState(false);
  useEffect(() => {
    if (offFetcher.state === "idle" && offFetcher.data?.scheduleRemoved) setAskOff(false);
  }, [offFetcher.state, offFetcher.data]);
  const existing = schedules.find((s) => s.sourceShop === src) || null;

  const [frequency, setFrequency] = useState(
    frequencyForSchedule(existing, allowedFrequencies),
  );
  const [hourUtc, setHourUtc] = useState(existing?.hourUtc ?? 3);
  const [dayOfWeek, setDayOfWeek] = useState(existing?.dayOfWeek ?? 1);
  const [notify, setNotify] = useState(existing?.notify ?? true);
  const [notifyEmail, setNotifyEmail] = useState(existing?.notifyEmail ?? "");

  // Switching source store swaps which schedule is being edited.
  useEffect(() => {
    setFrequency(frequencyForSchedule(existing, allowedFrequencies));
    setHourUtc(existing?.hourUtc ?? 3);
    setDayOfWeek(existing?.dayOfWeek ?? 1);
    setNotify(existing?.notify ?? true);
    setNotifyEmail(existing?.notifyEmail ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  if (connections.length === 0) return null;
  const saving = scheduleFetcher.state !== "idle";
  const freqLabel = (f) => t(FREQUENCY_LABEL[f] || f);
  const pickedNames = picked
    .map((id) => t(TYPES.find((x) => x.id === id)?.name || id))
    .join(", ");

  return (
    <div className="zs-card" id="automatic-sync" style={{ marginTop: 22 }}>
      <div className="zs-auto-head">
        <div className="zs-auto-ico">
          <Clock size={19} />
        </div>
        <div>
          <h3>{t("Automatic sync")}</h3>
          <p>
            {t("Run this sync on a schedule, without opening the app — the same as pressing Sync yourself.")}
          </p>
        </div>
      </div>

      {!canSchedule ? (
        <div className="zs-locked">
          <Lock size={15} />
          <span>
            {t("Automatic sync isn't included on the {plan} plan.", { plan: t(PLAN_NAME[plan] || plan) })}{" "}
            <RouterLink to="/app/plan">{t("See plans")}</RouterLink>{" "}
            {t("— Starter syncs weekly, Growth daily, Pro every 6 hours.")}
          </span>
        </div>
      ) : (
        <>
          {existing && (
            <div className={`zs-sched-state ${existing.enabled ? "on" : "off"}`}>
              <div>
                <b>{freqLabel(existing.frequency)}</b>
                {" · "}
                {existing.dataTypes.length === 1
                  ? t("{n} data type", { n: 1 })
                  : t("{n} data types", { n: existing.dataTypes.length })}
                <div className="zs-sched-meta">
                  {t("Next run {date} UTC", { date: existing.nextRunLabel })}
                  {existing.lastRunLabel
                    ? ` · ${t("last ran {date} UTC", { date: existing.lastRunLabel })}`
                    : ""}
                </div>
              </div>
              {!askOff && (
                <button type="button" className="zs-btn-link" disabled={saving} onClick={() => setAskOff(true)}>
                  <Trash2 size={13} /> {t("Turn off")}
                </button>
              )}
            </div>
          )}
          {existing && askOff && <UnscheduleConfirm src={src} fetcher={offFetcher} onClose={() => setAskOff(false)} />}

          {existing?.lastError && (
            <div className="zs-banner err" style={{ marginBottom: 12 }}>
              <AlertCircle size={16} /> {tStatus(t, existing.lastError)}
            </div>
          )}

          <scheduleFetcher.Form method="post" className="zs-sched-form">
            <input type="hidden" name="intent" value="schedule" />
            <input type="hidden" name="sourceShop" value={src} />
            <input type="hidden" name="types" value={picked.join(",")} />

            <label className="zs-field">
              <span>{t("How often")}</span>
              <select
                className="zs-select"
                name="frequency"
                value={frequency}
                onChange={(e) => setFrequency(e.target.value)}
              >
                {allowedFrequencies.map((f) => (
                  <option key={f} value={f}>
                    {freqLabel(f)}
                  </option>
                ))}
              </select>
            </label>

            {frequency === "weekly" && (
              <label className="zs-field">
                <span>{t("Day")}</span>
                <select
                  className="zs-select"
                  name="dayOfWeek"
                  value={dayOfWeek}
                  onChange={(e) => setDayOfWeek(Number(e.target.value))}
                >
                  {DAYS.map((d, i) => (
                    <option key={d} value={i}>
                      {t(d)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {frequency !== "every6h" && (
              <label className="zs-field">
                <span>{t("Time (UTC)")}</span>
                <select
                  className="zs-select"
                  name="hourUtc"
                  value={hourUtc}
                  onChange={(e) => setHourUtc(Number(e.target.value))}
                >
                  {Array.from({ length: 24 }, (_, h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, "0")}:00
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="zs-check">
              <input
                type="checkbox"
                name="notify"
                checked={notify}
                onChange={(e) => setNotify(e.target.checked)}
              />
              <span>{t("Email me the results")}</span>
            </label>

            {notify && (
              <label className="zs-field">
                <span>{t("Send to")}</span>
                <input
                  className="zs-input"
                  type="email"
                  name="notifyEmail"
                  value={notifyEmail}
                  placeholder={t("your store's contact email")}
                  onChange={(e) => setNotifyEmail(e.target.value)}
                />
              </label>
            )}

            <div style={{ flexBasis: "100%" }}>
              <OverwriteNote picked={picked} keepsBackups={planHas(plan, "backups")} auto />
            </div>
            <button className="zs-btn" disabled={saving || picked.length === 0}>
              {saving ? (
                <>
                  <Loader2 size={15} className="zs-spin" /> {t("Saving…")}
                </>
              ) : (
                <>
                  <Clock size={15} /> {existing ? t("Update schedule") : t("Turn on")}
                </>
              )}
            </button>
          </scheduleFetcher.Form>

          <div className="zs-sched-hint">
            {t("Uses the data types selected above ({types}). Runs are billed against your monthly quota just like manual ones, and appear in History. You'll only be emailed when a run adds something or fails — a sync that finds nothing new stays quiet.", {
              types: pickedNames || t("none yet"),
            })}
          </div>

          {scheduleFetcher.data?.error && (
            <div className="zs-banner err">
              <AlertCircle size={16} /> {tError(t, scheduleFetcher.data)}
            </div>
          )}
          {scheduleFetcher.data?.scheduleSaved && existing && (
            <div className="zs-banner ok">
              <CheckCircle2 size={16} /> {t("Automatic sync is on.")}
            </div>
          )}
          {offFetcher.data?.scheduleRemoved && !existing && (
            <div className="zs-banner ok">
              <CheckCircle2 size={16} /> {t("Automatic sync turned off.")}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
