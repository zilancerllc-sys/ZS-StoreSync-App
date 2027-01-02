import { networkSafeAction } from "../network-safe.js";
import { useEffect, useRef, useState } from "react";
import { useLoaderData, useFetcher, useRevalidator, useSearchParams, Link as RouterLink } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { brandStyles } from "./zs-styles.js";
import ConfirmPanel from "../components/ConfirmPanel";
import { previewForProduct } from "../lib/admin-ui.js";
import { useLocale, useT } from "../i18n";
import {
  backupOverview,
  listProducts,
  productHistory,
  restorePreview,
  requestManualBackup,
  startRestore,
  cancelRestore,
  ensureBackupRow,
} from "../store-backup.server";
import db from "../db.server";
import { ShieldCheck, RotateCcw, Search, History, AlertTriangle, CheckCircle2, Clock, XCircle, Trash2 } from "lucide-react";

const PAGE = 50;

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  await ensureBackupRow(shop).catch(() => null);
  const url = new URL(request.url);
  const q = url.searchParams.get("q") || "";
  const page = Math.max(0, Number(url.searchParams.get("page") || 0) || 0);
  const productGid = url.searchParams.get("product");
  const [overview, deleted, products, history] = await Promise.all([
    backupOverview(shop),
    listProducts(shop, { deleted: true, take: 200 }),
    listProducts(shop, { q, take: PAGE, skip: page * PAGE }),
    productGid ? productHistory(shop, productGid) : null,
  ]);
  const restore = overview.restores[0] || null;
  return {
    overview: {
      ...overview,
      restores: undefined,
      runs: overview.runs.map((r) => ({ ...r, error: r.error ? r.error.split("\n").slice(0, 5).join("\n") : null })),
    },
    restore: restore ? { ...restore, itemsJson: undefined, log: restore.logJson ? JSON.parse(restore.logJson).filter((l) => !l.making).slice(-40) : [], logJson: undefined } : null,
    deleted,
    products,
    history,
    q,
    page,
  };
};

// A dropped connection shows an inline error on the card, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "backup-now") return { ...(await requestManualBackup(shop)), intent };
  if (intent === "preview") {
    // the id comes back with the answer: the page shows a comparison only next
    // to the version it was made for
    const versionId = String(form.get("versionId") || "");
    return { versionId, preview: await restorePreview(shop, versionId) };
  }
  if (intent === "cancel") {
    await cancelRestore(shop, String(form.get("id") || ""));
    return { ok: true };
  }
  if (intent === "restore" || intent === "restore-all-deleted") {
    let items = [];
    if (intent === "restore-all-deleted") {
      const rows = await db.backupProduct.findMany({
        where: { shop, deletedAt: { not: null }, restoredAt: null },
        select: { productGid: true },
      });
      items = rows.map((r) => ({ productGid: r.productGid }));
    } else {
      try {
        items = JSON.parse(String(form.get("items") || "[]"));
      } catch {
        items = [];
      }
    }
    const started = await startRestore(shop, items, {
      onHandleTaken: form.get("onHandleTaken") === "overwrite" ? "overwrite" : "skip",
      restoreStock: form.get("restoreStock") !== "0",
    });
    return { ...started, intent: "restore" };
  }
  return { error: "Unknown action." };
};

const STATUS_ICON = {
  ok: <CheckCircle2 size={14} />,
  completed: <CheckCircle2 size={14} />,
  partial: <AlertTriangle size={14} />,
  failed: <XCircle size={14} />,
  running: <Clock size={14} />,
  stopped: <XCircle size={14} />,
};
const STATUS_LABEL = { ok: "Done", completed: "Done", partial: "Partly done", failed: "Failed", running: "Running", stopped: "Stopped", restored: "Restored", skipped: "Skipped" };
const PLAN_NAME = { free: "Free", starter: "Starter", growth: "Growth", pro: "Pro" };

function mb(bytes) {
  if (!bytes) return "0 MB";
  const v = bytes / (1024 * 1024);
  return v < 1 ? "<1 MB" : v < 1024 ? `${v.toFixed(0)} MB` : `${(v / 1024).toFixed(1)} GB`;
}

// "Small: Price" → keep the variant name, translate the field name
function fieldLabel(t, field) {
  const i = field.lastIndexOf(": ");
  return i < 0 ? t(field) : field.slice(0, i + 2) + t(field.slice(i + 2));
}

export default function Backups() {
  const { overview, restore, deleted, products, history, q, page } = useLoaderData();
  const t = useT();
  const locale = useLocale();
  const [params, setParams] = useSearchParams();
  const revalidator = useRevalidator();
  const act = useFetcher();
  const preview = useFetcher();
  const [picked, setPicked] = useState(() => new Set());
  const [onHandleTaken, setOnHandleTaken] = useState("skip");
  const [restoreStock, setRestoreStock] = useState(true);
  const [search, setSearch] = useState(q);
  // What the merchant is being asked to confirm: nothing is written before that.
  const [ask, setAsk] = useState(null); // { kind: "version" | "selected" | "all", ... }
  // A fixed time zone keeps the server render and the browser's hydration
  // producing the same text (as on History): a mismatch breaks the controls.
  const fmt = (d) =>
    d
      ? `${new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(new Date(d))} UTC`
      : "—";

  const running = restore?.status === "running" || overview.runs[0]?.status === "running";
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => revalidator.revalidate(), 4000);
    return () => clearInterval(timer);
  }, [running, revalidator]);
  useEffect(() => {
    if (act.state === "idle" && act.data) revalidator.revalidate();
  }, [act.state, act.data]);

  // "Back up now" only queues it; watch for the run so the page shows it start.
  const lastRunId = overview.runs[0]?.id || "";
  const [queuedAfter, setQueuedAfter] = useState(null);
  useEffect(() => {
    if (act.state === "idle" && act.data?.intent === "backup-now" && act.data.ok) setQueuedAfter(lastRunId);
    if (act.state === "idle" && act.data?.intent === "restore" && !act.data.error) setAsk(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [act.state, act.data]);
  const queued = queuedAfter !== null && queuedAfter === lastRunId;
  useEffect(() => {
    if (!queued) return undefined;
    const timer = setInterval(() => revalidator.revalidate(), 10000);
    const stop = setTimeout(() => setQueuedAfter(null), 10 * 60 * 1000);
    return () => {
      clearInterval(timer);
      clearTimeout(stop);
    };
  }, [queued, revalidator]);

  // The versions card sits between two long lists: bring it into view.
  const versionsRef = useRef(null);
  const openGid = history?.product?.productGid || "";
  useEffect(() => {
    setAsk(null);
    if (!openGid || !versionsRef.current) return;
    versionsRef.current.scrollIntoView({ block: "start" });
    versionsRef.current.focus({ preventScroll: true });
  }, [openGid]);
  const shown = preview.state === "idle" ? previewForProduct(preview.data, history) : null;

  const { rules, row, plan } = overview;
  const send = (data) => act.submit(data, { method: "post" });
  const confirmRestore = () => {
    setAsk({ ...ask, sent: true });
    const opts = { onHandleTaken, restoreStock: restoreStock ? "1" : "0" };
    if (ask.kind === "all") {
      send({ intent: "restore-all-deleted", ...opts });
      return;
    }
    // picks are cleared once sent: restored products leave the Deleted list
    // and their histories move to new ids, so sending them again would fail
    setPicked(new Set());
    send({ intent: "restore", items: JSON.stringify(ask.items), ...opts });
  };
  const restoring = act.state !== "idle" && String(act.formData?.get("intent") || "").startsWith("restore");
  const askError = ask?.sent && act.state === "idle" ? act.data?.error : null;
  const blocked = act.state !== "idle" || restore?.status === "running";
  // What happens when another product already has the URL, and to stock: the
  // two choices above the Deleted list, said again where they take effect.
  const choiceLines = (
    <>
      <li>
        {onHandleTaken === "overwrite"
          ? t("If another product already uses the same URL, that product is overwritten: its text, prices, variants and images are replaced. What it has now is saved first as a version.")
          : t("If another product already uses the same URL, the deleted product is skipped and nothing is changed.")}
      </li>
      <li>{restoreStock ? t("Saved stock levels are restored too.") : t("Stock levels are not restored: the products come back with 0 in stock.")}</li>
    </>
  );
  const toggle = (gid) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(gid)) next.delete(gid);
      else next.add(gid);
      return next;
    });
  const openProduct = (gid) => {
    const next = new URLSearchParams(params);
    if (gid) next.set("product", gid);
    else next.delete("product");
    setParams(next, { preventScrollReset: true });
  };

  return (
    <s-page heading={t("Backups")} inlineSize="large">
      <style dangerouslySetInnerHTML={{ __html: brandStyles + pageStyles }} />
      <div className="zs-section-wrap">
        <div className="zs-root">
          <div className="zs-wrap">
            <div className="zs-sec-eyebrow">{t("Store backup")}</div>
            <h2 className="zs-sec-title">{t("Product backups")}</h2>
            <p className="zs-lead">
              {t("Every product is saved on a schedule, with its images, variants, prices, SEO, metafields and collections. If products are deleted or changed by mistake, bring any saved version back in one click.")}
            </p>

            {act.data?.error && !ask && <div className="zs-note err" role="alert">{t(act.data.error)}</div>}
            {act.state === "idle" && act.data?.intent === "restore" && !act.data.error && (
              <div className="zs-note ok" role="status">{t("Restore started. Follow it under “Last restore” below.")}</div>
            )}
            {queued && !running && (
              <div className="zs-note ok" role="status">{t("Backup requested. It starts within a few minutes and shows up under “Recent backups”.")}</div>
            )}

            {!overview.configured && (
              <div className="zs-note err">{t("Backups are being set up on our side. Please check back soon.")}</div>
            )}

            {!rules ? (
              <div className="zs-card zs-upsell">
                <ShieldCheck size={28} color="var(--zs-clay)" />
                <div>
                  <div className="zs-card-t">{t("Backups are part of every paid plan")}</div>
                  <ul className="zs-list">
                    <li>{t("Starter: daily backup, up to {n} products", { n: 500 })}</li>
                    <li>{t("Growth: daily backup, up to {n} products", { n: "5,000" })}</li>
                    <li>{t("Pro: a backup every 6 hours, up to {n} products", { n: "100,000" })}</li>
                    <li>{t("Every version is kept for as long as you stay on a paid plan.")}</li>
                  </ul>
                  {row?.purgeAfter && (
                    <p className="zs-warn">
                      {t("Your saved backups will be deleted on {date}. Choose a paid plan before then to keep them.", { date: fmt(row.purgeAfter) })}
                    </p>
                  )}
                  <RouterLink to="/app/plan" className="zs-btn">{t("See plans")}</RouterLink>
                </div>
              </div>
            ) : (
              <div className="zs-grid">
                <div className="zs-card">
                  <div className="zs-card-t"><ShieldCheck size={16} /> {t("Status")}</div>
                  <div className="zs-kv"><span>{t("Plan")}</span><b>{t(PLAN_NAME[plan] || plan)} · {rules.frequency === "every6h" ? t("every 6 hours") : t("daily")}</b></div>
                  <div className="zs-kv"><span>{t("Last backup")}</span><b>{fmt(row?.lastOkAt)}</b></div>
                  <div className="zs-kv"><span>{t("Next backup")}</span><b>{row?.enabled ? fmt(row?.nextRunAt) : "—"}</b></div>
                  <div className="zs-kv"><span>{t("Products backed up")}</span><b>{overview.held}</b></div>
                  <div className="zs-kv"><span>{t("Saved versions")}</span><b>{overview.versions}</b></div>
                  <div className="zs-kv"><span>{t("Storage used")}</span><b>{mb(overview.bytes)}</b></div>
                  {row?.overCap > 0 && (
                    <p className="zs-warn">
                      {t("{n} products are over your plan's limit of {max} and are not backed up.", { n: row.overCap, max: rules.maxProducts })}{" "}
                      <RouterLink to="/app/plan">{t("Upgrade")}</RouterLink>
                    </p>
                  )}
                  <button type="button" className="zs-btn" disabled={act.state !== "idle" || running || queued} onClick={() => send({ intent: "backup-now" })}>
                    {t("Back up now")}
                  </button>
                </div>

                <div className="zs-card">
                  <div className="zs-card-t"><History size={16} /> {t("Recent backups")}</div>
                  {overview.runs.length === 0 ? (
                    <div className="zs-muted">{t("The first backup starts within a few minutes.")}</div>
                  ) : (
                    overview.runs.map((r) => (
                      <div key={r.id} className="zs-run">
                        <span className={`zs-status ${r.status}`}>{STATUS_ICON[r.status]} {t(STATUS_LABEL[r.status] || r.status)}</span>
                        <span className="zs-muted">{fmt(r.startedAt)}</span>
                        <div className="zs-run-s">{r.summary || r.error || ""}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {restore && (
              <div className="zs-card">
                <div className="zs-card-t"><RotateCcw size={16} /> {t("Last restore")}</div>
                <div className="zs-kv">
                  <span className={`zs-status ${restore.status}`}>{STATUS_ICON[restore.status]} {t(STATUS_LABEL[restore.status] || restore.status)}</span>
                  <b>{t("{done} of {total} done · {restored} restored · {skipped} skipped · {failed} failed", restore)}</b>
                </div>
                {restore.status === "running" && (
                  <>
                    <div className="zs-bar"><div style={{ width: `${Math.round((restore.done / Math.max(restore.total, 1)) * 100)}%` }} /></div>
                    <button type="button" className="zs-btn zs-btn-ghost" onClick={() => send({ intent: "cancel", id: restore.id })}>{t("Stop")}</button>
                  </>
                )}
                {restore.log.length > 0 && (
                  <details>
                    <summary>{t("Details")}</summary>
                    <ul className="zs-log">
                      {restore.log.map((l, i) => (
                        <li key={i} className={l.s}><b>{l.t}</b> — {t(STATUS_LABEL[l.s] || l.s)}{l.m ? `: ${l.m}` : ""}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}

            {rules && (
              <div className="zs-card">
                <div className="zs-card-t"><Trash2 size={16} /> {t("Deleted products")} ({deleted.total})</div>
                {deleted.total === 0 ? (
                  <div className="zs-muted">{t("No deleted products. If any product is deleted, it shows up here and can be brought back.")}</div>
                ) : (
                  <>
                    <div className="zs-opts">
                      <label>
                        <input type="checkbox" checked={restoreStock} onChange={(e) => setRestoreStock(e.target.checked)} /> {t("Restore stock levels")}
                      </label>
                      <label>
                        {t("If another product already uses the same URL:")}{" "}
                        <select value={onHandleTaken} onChange={(e) => setOnHandleTaken(e.target.value)}>
                          <option value="skip">{t("skip it")}</option>
                          <option value="overwrite">{t("replace that product")}</option>
                        </select>
                      </label>
                    </div>
                    <div className="zs-actions">
                      <button
                        type="button"
                        className="zs-btn"
                        disabled={blocked}
                        onClick={() => setAsk({ kind: "all" })}
                      >
                        <RotateCcw size={14} /> {t("Restore all {n} deleted products", { n: deleted.total })}
                      </button>
                      <button
                        type="button"
                        className="zs-btn zs-btn-ghost"
                        disabled={!picked.size || blocked}
                        onClick={() => setAsk({ kind: "selected", items: [...picked].map((productGid) => ({ productGid })) })}
                      >
                        {t("Restore selected ({n})", { n: picked.size })}
                      </button>
                    </div>
                    {(ask?.kind === "all" || ask?.kind === "selected") && (
                      <ConfirmPanel
                        key={ask.kind}
                        title={
                          ask.kind === "all"
                            ? deleted.total === 1
                              ? t("Bring back the deleted product?")
                              : t("Bring back all {n} deleted products?", { n: deleted.total })
                            : ask.items.length === 1
                              ? t("Bring back the selected product?")
                              : t("Bring back the {n} selected products?", { n: ask.items.length })
                        }
                        confirm={restoring ? t("Starting…") : t("Yes, restore")}
                        busy={restoring}
                        error={askError}
                        onCancel={() => setAsk(null)}
                        onConfirm={confirmRestore}
                      >
                        <ul>
                          <li>{t("Each one is created again in your store from its newest saved version, with the same status it had.")}</li>
                          {choiceLines}
                        </ul>
                      </ConfirmPanel>
                    )}
                    <p className="zs-muted">{t("Restored products come back as new products with the same URL, SKUs, images and prices. Shopify gives them a new ID.")}</p>
                    {deleted.total > deleted.rows.length && (
                      <p className="zs-muted">
                        {t("Showing the {shown} most recently deleted of {total}. Restoring all deleted products includes the ones not shown.", { shown: deleted.rows.length, total: deleted.total })}
                      </p>
                    )}
                    <div className="zs-scroll">
                    <table className="zs-tbl">
                      <thead>
                        <tr><th /><th>{t("Product")}</th><th>{t("SKU")}</th><th>{t("Deleted")}</th><th /></tr>
                      </thead>
                      <tbody>
                        {deleted.rows.map((p) => (
                          <tr key={p.id}>
                            <td><input type="checkbox" aria-label={t("Select {title}", { title: p.title })} checked={picked.has(p.productGid)} onChange={() => toggle(p.productGid)} /></td>
                            <td>
                              {p.title}
                              {/* a product another product's restore was written over */}
                              {p.deletedVia === "replaced" && <span className="zs-pill">{t("replaced by a restore")}</span>}
                              <div className="zs-muted">/{p.handle}</div>
                            </td>
                            <td className="zs-muted">{(p.skus || "").slice(0, 40)}</td>
                            <td>{fmt(p.deletedAt)}</td>
                            <td><button type="button" className="zs-link" onClick={() => openProduct(p.productGid)}>{t("Versions")}</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </>
                )}
              </div>
            )}

            {rules && history && (
              <div className="zs-card zs-versions" id="versions" ref={versionsRef} tabIndex={-1}>
                <div className="zs-card-t">
                  <History size={16} /> {t("Versions of {title}", { title: history.product.title })}
                  <button type="button" className="zs-link zs-right" onClick={() => openProduct(null)}>{t("Close")}</button>
                </div>
                <p className="zs-muted">{t("A new version is saved each time the product changed. Pick any version to see what restoring it would change.")}</p>
                {ask?.kind === "version" && (
                  <ConfirmPanel
                    key={ask.version.id}
                    title={t("Restore “{title}” to the version saved {date}?", { title: history.product.title, date: fmt(ask.version.capturedAt) })}
                    confirm={restoring ? t("Starting…") : t("Yes, restore this version")}
                    busy={restoring}
                    error={askError}
                    onCancel={() => setAsk(null)}
                    onConfirm={confirmRestore}
                  >
                    {history.product.deletedAt && !history.product.restoredAt ? (
                      <ul>
                        <li>{t("This product is deleted. It is created again in your store from this version, with a new ID.")}</li>
                        {choiceLines}
                      </ul>
                    ) : (
                      <ul>
                        <li>{t("The live product is overwritten: title, description, URL, status, tags, SEO, prices, SKUs, options, metafields and collections go back to what they were then.")}</li>
                        <li>{t("Variants and images added after that date are removed from the product.")}</li>
                        <li>{t("Stock of variants that are still on the product is not changed.")}</li>
                        <li>{t("What the product has now is saved first as a version of its own. To undo the restore, bring that version back.")}</li>
                      </ul>
                    )}
                  </ConfirmPanel>
                )}
                <div className="zs-scroll">
                <table className="zs-tbl">
                  <thead>
                    <tr><th>{t("Saved")}</th><th>{t("What changed")}</th><th>{t("Price")}</th><th>{t("Variants")}</th><th>{t("Images")}</th><th /></tr>
                  </thead>
                  <tbody>
                    {history.versions.map((v, i) => (
                      <tr key={v.id}>
                        <td>{fmt(v.capturedAt)}{i === 0 && <span className="zs-pill">{t("latest")}</span>}</td>
                        <td>{v.missing ? <span className="zs-muted">{t("Saved copy missing")}</span> : v.changes.map((c) => t(c)).join(", ")}</td>
                        <td>{v.price ?? "—"}</td>
                        <td>{v.variants}</td>
                        <td>{v.images}</td>
                        <td className="zs-nowrap">
                          <button type="button" className="zs-link" onClick={() => preview.submit({ intent: "preview", versionId: v.id }, { method: "post" })}>
                            {t("Preview")}
                          </button>{" "}
                          <button
                            type="button"
                            className="zs-btn zs-btn-sm"
                            disabled={blocked || v.missing}
                            onClick={() => setAsk({ kind: "version", version: v, items: [{ productGid: history.product.productGid, versionId: v.id }] })}
                          >
                            {t("Restore this version")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
                {history.more && <p className="zs-muted">{t("Showing the newest {n} versions.", { n: history.versions.length })}</p>}
                {preview.state !== "idle" && <div className="zs-muted" role="status">{t("Comparing with the live product…")}</div>}
                {preview.state === "idle" && preview.data?.error && <div className="zs-note err" role="alert">{t(preview.data.error)}</div>}
                {shown && (
                  <div className="zs-preview" role="status">
                    <div className="zs-preview-t">{t("What restoring the version saved {date} would change", { date: fmt(shown.version.capturedAt) })}</div>
                    {shown.preview.error ? (
                      <div className="zs-note err">{t(shown.preview.error)}</div>
                    ) : shown.preview.gone ? (
                      <div className="zs-note">{t("This product is deleted from the store. Restoring creates it again from this version.")}</div>
                    ) : shown.preview.rows.length === 0 ? (
                      <div className="zs-note">{t("The live product already matches this version.")}</div>
                    ) : (
                      <div className="zs-scroll">
                      <table className="zs-tbl">
                        <thead><tr><th>{t("Field")}</th><th>{t("Now on the store")}</th><th>{t("After restore")}</th></tr></thead>
                        <tbody>
                          {shown.preview.rows.map((r, i) => (
                            <tr key={i}><td>{fieldLabel(t, r.field)}</td><td className="zs-old">{r.before || "—"}</td><td className="zs-new">{r.after || "—"}</td></tr>
                          ))}
                        </tbody>
                      </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {rules && (
              <div className="zs-card">
                <div className="zs-card-t"><Search size={16} /> {t("All backed-up products")} ({products.total})</div>
                <form
                  className="zs-search"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const next = new URLSearchParams(params);
                    if (search) next.set("q", search);
                    else next.delete("q");
                    next.delete("page");
                    setParams(next);
                  }}
                >
                  <input type="search" value={search} aria-label={t("Search by title, URL handle or SKU")} placeholder={t("Search by title, URL handle or SKU")} onChange={(e) => setSearch(e.target.value)} />
                  <button type="submit" className="zs-btn zs-btn-sm">{t("Search")}</button>
                </form>
                {products.total === 0 ? (
                  <p className="zs-muted" style={{ marginTop: 12 }}>
                    {q ? t("No saved product matches “{q}”.", { q }) : t("Nothing is saved yet. Products appear here after the first backup.")}
                  </p>
                ) : (
                <div className="zs-scroll">
                <table className="zs-tbl">
                  <thead><tr><th>{t("Product")}</th><th>{t("Versions")}</th><th>{t("Last changed")}</th><th /></tr></thead>
                  <tbody>
                    {products.rows.map((p) => (
                      <tr key={p.id}>
                        <td>{p.title}{p.deletedAt && !p.restoredAt && <span className="zs-pill red">{t("deleted")}</span>}<div className="zs-muted">/{p.handle}</div></td>
                        <td>{p.versionCount}</td>
                        <td>{fmt(p.lastChangedAt)}</td>
                        <td><button type="button" className="zs-link" onClick={() => openProduct(p.productGid)}>{t("Versions")}</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
                )}
                {products.total > PAGE && (
                  <div className="zs-actions">
                    <button type="button" className="zs-btn zs-btn-ghost zs-btn-sm" disabled={page === 0} onClick={() => setParams((p) => { p.set("page", String(page - 1)); return p; })}>{t("Previous")}</button>
                    <span className="zs-muted">{t("Page {n} of {total}", { n: page + 1, total: Math.ceil(products.total / PAGE) })}</span>
                    <button type="button" className="zs-btn zs-btn-ghost zs-btn-sm" disabled={(page + 1) * PAGE >= products.total} onClick={() => setParams((p) => { p.set("page", String(page + 1)); return p; })}>{t("Next")}</button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </s-page>
  );
}

const pageStyles = `
  .zs-root{--zs-font-display:"Fraunces",Georgia,serif;--zs-font-body:"Hanken Grotesk",-apple-system,sans-serif;font-family:var(--zs-font-body);color:var(--zs-dark);}
  .zs-section-wrap{width:100vw;position:relative;left:50%;right:50%;margin-left:-50vw;margin-right:-50vw;box-sizing:border-box;}
  .zs-sec-eyebrow{font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:var(--zs-clay);margin-bottom:6px;}
  .zs-sec-title{font-family:var(--zs-font-display);font-size:22px;font-weight:600;color:var(--zs-dark);margin:0 0 4px;letter-spacing:-.01em;}
  .zs-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%;}
  .zs-versions{scroll-margin-top:12px;outline:none;}
  .zs-preview-t{font-weight:700;font-size:13.5px;margin-bottom:4px;}
  .zs-note.ok{background:#eaf4e3;border-color:#cfe6c0;color:#2e6b1a;}
  .zs-wrap{max-width:1100px;margin:0 auto;padding:24px 16px 48px;}
  .zs-lead{color:var(--zs-dark-2);max-width:760px;margin:6px 0 18px;}
  .zs-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px;}
  @media(max-width:760px){.zs-grid{grid-template-columns:1fr;}}
  .zs-card{background:var(--zs-white);border:1px solid var(--zs-border);border-radius:14px;padding:18px;margin-bottom:16px;}
  .zs-card-t{font-weight:700;color:var(--zs-dark);display:flex;gap:8px;align-items:center;margin-bottom:10px;}
  .zs-upsell{display:flex;gap:16px;align-items:flex-start;}
  .zs-list{margin:6px 0 12px;padding-left:18px;color:var(--zs-dark-2);}
  .zs-kv{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px dashed var(--zs-border);}
  .zs-kv span{color:var(--zs-muted);}
  .zs-muted{color:var(--zs-muted);font-size:13px;}
  .zs-warn{color:#8a5a00;background:#fff6e0;border-radius:8px;padding:8px 10px;font-size:13px;}
  .zs-note{background:var(--zs-cream-soft);border:1px solid var(--zs-border);border-radius:10px;padding:10px 12px;margin:10px 0;}
  .zs-note.err{background:#fdecec;border-color:#f3c4c4;color:#8a1f1f;}
  .zs-btn{display:inline-flex;gap:6px;align-items:center;background:var(--zs-clay);color:#fff;border:0;border-radius:10px;padding:9px 14px;font-weight:600;cursor:pointer;text-decoration:none;margin-top:10px;}
  .zs-btn:disabled{opacity:.5;cursor:default;}
  .zs-btn-sm{padding:5px 10px;font-size:12px;margin-top:0;}
  .zs-link{background:none;border:0;color:var(--zs-clay-deep);text-decoration:underline;cursor:pointer;padding:0;}
  .zs-right{margin-left:auto;}
  .zs-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:8px 0;}
  .zs-opts{display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:var(--zs-dark-2);}
  .zs-tbl{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;}
  .zs-tbl th{text-align:left;color:var(--zs-muted);font-weight:600;padding:6px;border-bottom:1px solid var(--zs-border);}
  .zs-tbl td{padding:8px 6px;border-bottom:1px solid var(--zs-border);vertical-align:top;}
  .zs-nowrap{white-space:nowrap;}
  .zs-old{color:#8a1f1f;} .zs-new{color:#2f6a2a;}
  .zs-pill{display:inline-block;margin-left:6px;font-size:11px;background:var(--zs-sage-soft);color:var(--zs-sage-deep);border-radius:99px;padding:1px 8px;}
  .zs-pill.red{background:#fdecec;color:#8a1f1f;}
  .zs-run{padding:6px 0;border-bottom:1px dashed var(--zs-border);display:flex;gap:10px;flex-wrap:wrap;align-items:center;}
  .zs-run-s{width:100%;font-size:12px;color:var(--zs-dark-2);}
  .zs-status{display:inline-flex;gap:4px;align-items:center;font-size:12px;font-weight:600;}
  .zs-status.ok,.zs-status.completed{color:#2f6a2a;} .zs-status.failed{color:#8a1f1f;} .zs-status.partial{color:#8a5a00;}
  .zs-bar{height:8px;background:var(--zs-border);border-radius:99px;overflow:hidden;margin:8px 0;}
  .zs-bar div{height:100%;background:var(--zs-grad);}
  .zs-log{max-height:260px;overflow:auto;font-size:12px;padding-left:16px;}
  .zs-log li.failed{color:#8a1f1f;} .zs-log li.skipped{color:#8a5a00;}
  .zs-search{display:flex;gap:8px;}
  .zs-search input{flex:1;padding:7px 10px;border:1px solid var(--zs-border);border-radius:8px;}
  .zs-preview{margin-top:12px;}
`;

export const headers = (headersArgs) => boundary.headers(headersArgs);
