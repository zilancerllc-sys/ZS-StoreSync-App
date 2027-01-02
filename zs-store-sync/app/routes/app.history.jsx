import { networkSafeAction } from "../network-safe.js";
import { useEffect, useRef, useState } from "react";
import { useLoaderData, useFetcher, useRevalidator, Link as RouterLink } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { failStaleJobs } from "../jobs.server";
import { brandStyles } from "./zs-styles.js";
import { useLocale, useT } from "../i18n";
import { purgeExpiredItems, startUndoJob, undoableCounts } from "../undo.server";
import { UndoRunButton } from "../components/UndoRunButton";
import { RestoreRunButton } from "../components/RestoreRunButton";
import { restorableCounts, startRestoreJob } from "../backup.server";
import { Download } from "lucide-react";
import { StopRunButton } from "../components/StopRunButton";
import { downloadFile } from "../lib/download";
import { tStatus } from "../lib/status-text.js";
import {
  ArrowLeftRight, ChevronDown, CheckCircle2, AlertCircle, Clock, XCircle,
} from "lucide-react";

// Per-type stats are only useful if they parse into an object of counters —
// anything else (old rows, truncated writes) is treated as "not recorded".
function parseStatsJson(json) {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length
      ? v
      : null;
  } catch {
    return null;
  }
}

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  // Jobs left "running" by a server restart are marked failed, and undo
  // records past 30 days dropped. Independent housekeeping writes: run together (each await is a database
  // round trip, and this page used to make six of them one after another).
  await Promise.all([failStaleJobs(shop), purgeExpiredItems(shop)]);

  // logJson is deliberately NOT selected: each row can hold up to 100 KB of
  // log, so sending 50 of them made this page a multi-megabyte response for a
  // list where the logs are hidden until a row is expanded. The component
  // fetches them from /app/jobs/:id on demand instead.
  const jobs = await db.migrationJob.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      sourceShop: true,
      targetShop: true,
      mode: true,
      dataTypes: true,
      status: true,
      createdCount: true,
      updatedCount: true,
      skippedCount: true,
      failedCount: true,
      itemCount: true,
      summary: true,
      error: true,
      createdAt: true,
      finishedAt: true,
      // Small (a few hundred bytes) unlike logJson, so it rides along with the
      // list instead of needing a second request.
      statsJson: true,
    },
  });

  const jobIds = jobs.map((j) => j.id);
  const [undoable, restorable, undoJobs] = await Promise.all([
    undoableCounts(shop, jobIds),
    restorableCounts(shop, jobIds),
    // An undo is its own job (mode "undo", undoOfJobId = the run it reverses).
    // Without this the reversed run still read "1 created" with no sign it was undone.
    db.migrationJob.findMany({
      where: { shop, mode: "undo", undoOfJobId: { in: jobIds } },
      orderBy: { createdAt: "asc" },
      select: { undoOfJobId: true, status: true, finishedAt: true, createdAt: true },
    }),
  ]);
  const undoneBy = {};
  for (const u of undoJobs) {
    // Latest undo wins; a failed or stopped one that removed nothing still counts as tried.
    undoneBy[u.undoOfJobId] = { status: u.status, at: u.finishedAt || u.createdAt };
  }

  return {
    jobs: jobs.map((j) => ({
      id: j.id,
      undoable: j.status === "running" ? 0 : undoable[j.id] || 0,
      restorable: j.status === "running" ? 0 : restorable[j.id] || 0,
      undone: undoneBy[j.id] || null,
      sourceShop: j.sourceShop,
      targetShop: j.targetShop,
      mode: j.mode,
      dataTypes: j.dataTypes ? j.dataTypes.split(",") : [],
      status: j.status,
      created: j.createdCount,
      updated: j.updatedCount,
      skipped: j.skippedCount,
      failed: j.failedCount,
      total: j.itemCount,
      summary: j.summary,
      error: j.error,
      // null for runs from before statsJson existed — the UI falls back to
      // plain type chips for those rather than showing zeroes it cannot back up.
      stats: parseStatsJson(j.statsJson),
      createdAt: j.createdAt,
      finishedAt: j.finishedAt,
    })),
  };
};

const pageStyles = `
  .zs-root{--zs-font-display:"Fraunces",Georgia,serif;--zs-font-body:"Hanken Grotesk",sans-serif;
    --zs-r-sm:10px;--zs-r-md:14px;--zs-r-lg:20px;
    --zs-shadow-sm:0 1px 2px rgba(58,49,40,.04),0 2px 8px rgba(58,49,40,.05);
    font-family:var(--zs-font-body);-webkit-font-smoothing:antialiased;color:var(--zs-dark);}
  .zs-section-wrap{width:100vw;position:relative;left:50%;right:50%;margin-left:-50vw;margin-right:-50vw;padding:1.5rem;box-sizing:border-box;}
  .zs-wrap{max-width:1400px;margin:0 auto;width:100%;}
  .zs-sec-eyebrow{font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:var(--zs-clay);margin-bottom:6px;}
  .zs-sec-title{font-family:var(--zs-font-display);font-size:22px;font-weight:600;margin:0 0 16px;letter-spacing:-.01em;}
  @keyframes zsFadeUp{from{opacity:0;transform:translateY(14px);}to{opacity:1;transform:translateY(0);}}
  .zs-reveal{opacity:0;animation:zsFadeUp .5s cubic-bezier(.2,.7,.2,1) forwards;}

  .zs-job{background:var(--zs-white);border:1px solid var(--zs-border);border-radius:var(--zs-r-md);margin-bottom:10px;overflow:hidden;box-shadow:var(--zs-shadow-sm);}
  /* A real <button> so the row is reachable by keyboard and announced as an
     expandable control; these reset the browser's button chrome. */
  .zs-job-head{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;cursor:pointer;gap:12px;width:100%;background:none;border:none;font:inherit;color:inherit;text-align:left;}
  .zs-job-head:hover{background:var(--zs-cream-soft);}
  .zs-job-left{display:flex;align-items:center;gap:12px;min-width:0;}
  .zs-job-ico{width:40px;height:40px;border-radius:11px;background:var(--zs-clay-soft);color:var(--zs-clay-deep);display:flex;align-items:center;justify-content:center;flex-shrink:0;}
  .zs-job-route{font-size:14px;font-weight:600;color:var(--zs-dark);overflow-wrap:anywhere;}
  .zs-job-meta{font-size:12px;color:var(--zs-muted);margin-top:3px;}
  .zs-job-right{display:flex;align-items:center;gap:14px;flex-shrink:0;}
  /* Phones (375px): two long store domains don't fit beside the status pill.
     Let the row wrap and the right side shrink instead of overflowing. */
  @media(max-width:480px){
    .zs-job-head{flex-wrap:wrap;}
    .zs-job-left{flex:1 1 100%;}
    .zs-job-left>div:last-child{min-width:0;}
    .zs-job-right{flex-shrink:1;min-width:0;margin-left:auto;}
  }
  .zs-status{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;padding:5px 11px;border-radius:20px;}
  .zs-status.completed{background:var(--zs-sage-soft);color:var(--zs-sage-deep);}
  .zs-status.partial{background:var(--zs-cream-tint);color:var(--zs-clay-deep);}
  .zs-status.running{background:var(--zs-camel-soft);color:var(--zs-clay-deep);}
  .zs-status.failed{background:#fbeaea;color:#9a3412;}
  .zs-status.queued{background:#eee;color:#555;}
  .zs-status.stopped{background:#eee;color:#555;}
  .zs-status.undone{background:#eee;color:#555;margin-right:6px;}
  .zs-undone-note{font-size:13px;color:var(--zs-muted);margin:0 0 12px;}
  .zs-chev{color:var(--zs-clay-deep);transition:transform .2s;}
  .zs-chev.open{transform:rotate(180deg);}

  .zs-job-body{padding:0 16px 16px;border-top:1px solid var(--zs-border);}
  .zs-counts{display:flex;gap:8px;margin:14px 0;flex-wrap:wrap;}
  .zs-count{background:var(--zs-cream-soft);border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);padding:8px 14px;}
  .zs-count .v{font-family:var(--zs-font-display);font-size:18px;font-weight:600;}
  .zs-count .l{font-size:10px;text-transform:uppercase;color:var(--zs-muted);letter-spacing:.4px;}
  .zs-types-row{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;}
  .zs-tchip{font-size:11px;font-weight:600;background:var(--zs-sage-soft);color:var(--zs-sage-deep);padding:3px 10px;border-radius:20px;}

  /* Per-type breakdown. Wrapper scrolls on its own so the five columns never
     force the page into a horizontal scroll on a narrow admin window. */
  .zs-bd-wrap{overflow-x:auto;margin-bottom:14px;border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);background:var(--zs-white);}
  .zs-bd{width:100%;border-collapse:collapse;min-width:420px;}
  .zs-bd th{text-align:right;font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--zs-muted);font-weight:700;padding:9px 12px;background:var(--zs-cream-tint);border-bottom:1px solid var(--zs-border);white-space:nowrap;}
  .zs-bd th:first-child{text-align:left;}
  .zs-bd td{padding:9px 12px;font-size:13px;text-align:right;border-bottom:1px solid var(--zs-border);font-variant-numeric:tabular-nums;}
  .zs-bd tr:last-child td{border-bottom:none;}
  .zs-bd td.ty{text-align:left;font-weight:600;color:var(--zs-dark);}
  .zs-bd td.ok{color:var(--zs-sage-deep);font-weight:700;}
  .zs-bd td.up{color:var(--zs-clay-deep);font-weight:700;}
  .zs-bd td.sk{color:var(--zs-muted);font-weight:600;}
  .zs-bd td.er{color:#9a3412;font-weight:700;}
  /* A zero is context, not a result — keep it readable but out of the way. */
  .zs-bd td.zero{color:var(--zs-muted);font-weight:400;}
  .zs-bd tr.quiet td.ty{font-weight:500;color:var(--zs-muted);}
  .zs-bd td.none{text-align:left;font-size:12px;color:var(--zs-muted);font-style:italic;}
  .zs-log{background:var(--zs-dark);border-radius:var(--zs-r-md);padding:14px 16px;max-height:240px;overflow:auto;font-family:ui-monospace,Menlo,monospace;font-size:12px;line-height:1.7;color:rgba(255,255,255,.8);}
  .zs-log div{white-space:pre-wrap;}
  .zs-empty{padding:3rem 1.5rem;text-align:center;border:1px dashed var(--zs-border);border-radius:var(--zs-r-md);background:var(--zs-white);}
  .zs-empty-t{font-family:var(--zs-font-display);font-size:18px;font-weight:600;margin:12px 0 6px;}
  .zs-empty-s{font-size:13px;color:var(--zs-muted);}
  .zs-btn{background:var(--zs-clay);color:#fff;border:none;padding:11px 20px;border-radius:var(--zs-r-sm);font-size:13px;font-weight:600;text-decoration:none;display:inline-flex;align-items:center;gap:7px;margin-top:14px;}
`;

const statusIcon = (s) =>
  s === "completed" ? <CheckCircle2 size={13} /> :
  s === "partial" ? <AlertCircle size={13} /> :
  s === "running" ? <Clock size={13} /> :
  s === "failed" ? <XCircle size={13} /> : <Clock size={13} />;

// The stored dataTypes are the internal keys ("blogPosts"); show merchants the
// same wording the Migrate page uses when they picked them.
const TYPE_LABEL = {
  products: "Products",
  collections: "Collections",
  pages: "Pages",
  discounts: "Discounts",
  files: "Files",
  menus: "Menus",
  redirects: "Redirects",
  metaobjects: "Metaobjects",
  blogPosts: "Blog Posts",
  inventory: "Stock levels",
  translations: "Translations",
  giftCards: "Gift cards",
  policies: "Store policies",
  theme: "Theme",
  locations: "Locations",
  shipping: "Shipping",
  markets: "Markets",
  b2b: "B2B companies",
  sellingPlans: "Selling plans",
  metafields: "Metafields",
  orders: "Orders",
  customers: "Customers",
};

const STATUS_LABEL = {
  running: "Running",
  completed: "Completed",
  partial: "Partial",
  failed: "Failed",
  stopped: "Stopped",
};

// eslint-disable-next-line react/prop-types
function UndoneBadge({ undone, t }) {
  const st = undone.status;
  const label =
    st === "running" ? "Undoing…" : st === "completed" ? "Undone" : st === "partial" || st === "stopped" ? "Partly undone" : null;
  if (!label) return null; // a failed undo: no mark, the run's Undo button stays
  return <span className="zs-status undone">↶ {t(label)}</span>;
}

const MODE_LABEL = { migrate: "Migration", sync: "Sync", undo: "Undo", dryrun: "Dry run", restore: "Restore" };

// Download a run's CSV report: busy while it downloads, a toast if it fails
// (a rejected promise used to vanish silently).
// eslint-disable-next-line react/prop-types
function ReportButton({ jobId }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const download = () => {
    if (busy) return;
    setBusy(true);
    downloadFile(`/app/job-report.csv?id=${encodeURIComponent(jobId)}`, "zs-storesync-report.csv")
      .catch((e) =>
        window.shopify?.toast?.show?.(e?.message ? t(e.message) : t("Download failed. Try again."), { isError: true }),
      )
      .finally(() => setBusy(false));
  };
  return (
    <button
      type="button"
      className="zs-btn zs-btn-ghost"
      style={{ marginBottom: 12 }}
      disabled={busy}
      aria-busy={busy}
      onClick={download}
    >
      <Download size={14} /> {busy ? t("Downloading…") : t("Download report (CSV)")}
    </button>
  );
}

export default function History() {
  const t = useT();
  const locale = useLocale();
  const { jobs } = useLoaderData();
  // An undo starts from this page, so keep its row current until it finishes.
  const revalidator = useRevalidator();
  const anyRunning = jobs.some((j) => j.status === "running");
  useEffect(() => {
    if (!anyRunning) return undefined;
    const timer = setInterval(() => revalidator.revalidate(), 4000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyRunning]);
  const [open, setOpen] = useState(null);

  // A fixed time zone keeps the server render and the browser's hydration
  // producing the same text — a mismatch here breaks the row toggles.
  const fmtDate = (d) =>
    `${new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
    }).format(new Date(d))} UTC`;

  // Logs are fetched per job when its row is expanded and cached for the visit,
  // together with the job status they were fetched at. A running job's log is
  // fetched again on every revalidation, and a cached log whose job has since
  // changed status is fetched again, so an open row never shows a frozen log.
  // /app/jobs/:id is already scoped to the authenticated shop, so this cannot
  // reach another merchant's job.
  const logFetcher = useFetcher();
  const [logsById, setLogsById] = useState({});
  const requestedRef = useRef(null);
  const fetchedStatusRef = useRef({});

  const statusOf = (id) => jobs.find((x) => x.id === id)?.status;
  const loadLog = (id) => {
    requestedRef.current = id;
    fetchedStatusRef.current[id] = statusOf(id);
    logFetcher.load(`/app/jobs/${id}`);
  };
  const isStale = (id) =>
    logsById[id] === undefined ||
    statusOf(id) === "running" ||
    fetchedStatusRef.current[id] !== statusOf(id);

  const toggle = (id) => {
    const next = open === id ? null : id;
    setOpen(next);
    // No "is the fetcher idle" guard: opening a second row while the first is
    // still loading must still fetch, otherwise that row shows "Loading log…"
    // forever. React Router replaces the in-flight request, and the effect
    // below files each response under its own job id.
    if (next && isStale(next)) loadLog(next);
  };

  // The page revalidates every few seconds while a job runs: refresh the open
  // row's log with it (and once more when its status changes, e.g. finishes).
  useEffect(() => {
    if (!open || logFetcher.state !== "idle") return;
    if (fetchedStatusRef.current[open] === undefined) return; // first load is toggle's
    if (isStale(open)) loadLog(open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobs]);

  useEffect(() => {
    if (logFetcher.state !== "idle") return;
    const job = logFetcher.data?.job;
    const id = job?.id ?? requestedRef.current;
    if (!id) return;
    // job is undefined when the request failed (404, network): keep the log
    // already shown, or an empty one rather than leaving the row stuck on
    // "Loading log…".
    setLogsById((prev) => ({ ...prev, [id]: job?.logs || prev[id] || [] }));
  }, [logFetcher.state, logFetcher.data]);

  return (
    <s-page heading={t("Migration History")} inlineSize="large">
      <style dangerouslySetInnerHTML={{ __html: brandStyles + pageStyles }} />
      <div className="zs-section-wrap">
        <div className="zs-root">
          <div className="zs-wrap zs-reveal">
            <div className="zs-sec-eyebrow">{t("Activity")}</div>
            <h2 className="zs-sec-title">{t("Migration History")}</h2>

            {jobs.length === 0 ? (
              <div className="zs-empty">
                <ArrowLeftRight size={34} color="var(--zs-camel)" />
                <div className="zs-empty-t">{t("No migrations yet")}</div>
                <div className="zs-empty-s">{t("Run your first transfer to see it here.")}</div>
                <RouterLink to="/app/migrate" className="zs-btn">
                  <ArrowLeftRight size={14} /> {t("Start a Migration")}
                </RouterLink>
              </div>
            ) : (
              jobs.map((j) => (
                <div key={j.id} className="zs-job">
                  <button
                    type="button"
                    className="zs-job-head"
                    onClick={() => toggle(j.id)}
                    aria-expanded={open === j.id}
                  >
                    <div className="zs-job-left">
                      <div className="zs-job-ico">
                        <ArrowLeftRight size={18} />
                      </div>
                      <div>
                        <div className="zs-job-route">
                          {j.sourceShop} → {j.targetShop}
                        </div>
                        <div className="zs-job-meta">
                          {t(MODE_LABEL[j.mode] || j.mode)} · {fmtDate(j.createdAt)}
                          {j.summary ? ` · ${j.summary}` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="zs-job-right">
                      {j.undone && <UndoneBadge undone={j.undone} t={t} />}
                      <span className={`zs-status ${j.status}`}>
                        {statusIcon(j.status)} {t(STATUS_LABEL[j.status] || j.status)}
                      </span>
                      <ChevronDown
                        size={18}
                        className={`zs-chev ${open === j.id ? "open" : ""}`}
                      />
                    </div>
                  </button>

                  {open === j.id && (
                    <div className="zs-job-body">
                      {j.stats ? (
                        <div className="zs-bd-wrap">
                          <table className="zs-bd">
                            <thead>
                              <tr>
                                <th>{t("Data type")}</th>
                                <th>{t("Created")}</th>
                                <th>{t("Updated")}</th>
                                <th>{t("Skipped")}</th>
                                <th>{t("Failed")}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {j.dataTypes.map((ty) => {
                                const s = j.stats[ty] || {};
                                const c = s.created || 0;
                                const u = s.updated || 0;
                                const k = s.skipped || 0;
                                const f = s.failed || 0;
                                const empty = !c && !u && !k && !f;
                                return (
                                  <tr key={ty} className={empty ? "quiet" : ""}>
                                    <td className="ty">{t(TYPE_LABEL[ty] || ty)}</td>
                                    {empty ? (
                                      <td className="none" colSpan={4}>
                                        {j.status === "stopped" && !j.stats[ty] ? t("not reached") : t("nothing to migrate")}
                                      </td>
                                    ) : (
                                      <>
                                        <td className={c ? "ok" : "zero"}>{c}</td>
                                        <td className={u ? "up" : "zero"}>{u}</td>
                                        <td className={k ? "sk" : "zero"}>{k}</td>
                                        <td className={f ? "er" : "zero"}>{f}</td>
                                      </>
                                    )}
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        // Run predates per-type tracking — show what was
                        // selected rather than counters we do not have.
                        <div className="zs-types-row">
                          {j.dataTypes.map((ty) => (
                            <span key={ty} className="zs-tchip">
                              {t(TYPE_LABEL[ty] || ty)}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="zs-counts">
                        <div className="zs-count"><div className="v">{j.created}</div><div className="l">{t("Created")}</div></div>
                        <div className="zs-count"><div className="v">{j.updated}</div><div className="l">{t("Updated")}</div></div>
                        <div className="zs-count"><div className="v">{j.skipped}</div><div className="l">{t("Skipped")}</div></div>
                        <div className="zs-count"><div className="v">{j.failed}</div><div className="l">{t("Failed")}</div></div>
                        <div className="zs-count"><div className="v">{j.total}</div><div className="l">{t("Total")}</div></div>
                      </div>
                      {j.undone?.status === "completed" && (
                        <div className="zs-undone-note">
                          {t("Undone on {date}: the items this run created were removed. The counts above show what the run did before that.", { date: fmtDate(j.undone.at) })}
                        </div>
                      )}
                      {j.error && (
                        <div style={{ color: "#9a3412", fontSize: 13, marginBottom: 12 }}>
                          {t("Error: {message}", { message: tStatus(t, j.error) })}
                        </div>
                      )}
                      {j.status === "running" && <StopRunButton jobId={j.id} />}
                      {j.status !== "running" && <ReportButton jobId={j.id} />}
                      {j.undoable > 0 && <UndoRunButton jobId={j.id} count={j.undoable} />}
                      {j.restorable > 0 && <RestoreRunButton jobId={j.id} count={j.restorable} />}
                      {logsById[j.id] === undefined ? (
                        <div className="zs-log">{t("Loading log…")}</div>
                      ) : (
                        logsById[j.id].length > 0 && (
                          <div className="zs-log">
                            {logsById[j.id].map((l, i) => <div key={i}>{l}</div>)}
                          </div>
                        )
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </s-page>
  );
}

// A dropped connection shows an inline error on the button, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent !== "undo" && intent !== "restore") return { ok: false, error: "Unknown action." };
  const jobId = String(form.get("jobId") || "");
  const started =
    intent === "restore" ? await startRestoreJob(session.shop, jobId) : await startUndoJob(session.shop, jobId);
  return started.jobId ? { ok: true, jobId: started.jobId } : { ok: false, error: started.error };
};

export const headers = (headersArgs) => boundary.headers(headersArgs);
