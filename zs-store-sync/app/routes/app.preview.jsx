import { networkSafeAction } from "../network-safe.js";
import { useEffect, useRef, useState } from "react";
import { useLoaderData, useFetcher, Link as RouterLink } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate, unauthenticated } from "../shopify.server";
import db from "../db.server";
import { getUsage } from "../credits.server";
import { getVerifiedConnection, listConnections } from "../connection.server";
import { previewCounts, DRY_RUN_TYPES } from "../migrator.server";
import { getActiveJob, startMigrationJob } from "../jobs.server";
import { brandStyles } from "./zs-styles.js";
import { useT } from "../i18n";
import { Eye, Loader2, AlertCircle, Lock } from "lucide-react";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  // only code-verified, still-authorized pairings can be previewed
  const connections = (await listConnections(shop)).filter(
    (c) => c.authorized && c.codeVerified,
  );
  const usage = await getUsage(shop);
  return {
    connections: connections.map((c) => ({ sourceShop: c.sourceShop })),
    allowedTypes: usage.allowedTypes,
    limits: usage.limits,
    remaining: usage.remaining,
    allowsOverage: usage.allowsOverage,
  };
};

// A dropped connection shows an inline error on the card, not a crash page.
export const clientAction = networkSafeAction;

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const sourceShop = String(form.get("sourceShop") || "").trim();
  const types = String(form.get("types") || "").split(",").filter(Boolean);

  if (!sourceShop || types.length === 0) {
    return { ok: false, error: "Select a source store and data types." };
  }

  // SECURITY: only code-verified pairings may read the source store's counts.
  const conn = await getVerifiedConnection(shop, sourceShop);
  if (!conn) {
    return {
      ok: false,
      error:
        "This source store isn't verified for your store. Connect it with its connection code on the Migrate page first.",
    };
  }

  const srcSession = await db.session.findFirst({
    where: { shop: sourceShop, isOnline: false },
  });
  if (!srcSession?.accessToken) {
    return { ok: false, error: "Source not authorized. Connect it on the Migrate page." };
  }

  if (form.get("intent") === "dryrun") {
    const dryTypes = types.filter((t) => DRY_RUN_TYPES.includes(t));
    if (dryTypes.length === 0) {
      return {
        ok: false,
        error: "Item-by-item check covers Products, Collections, Pages, Blog posts, Discounts, Redirects, Menus, Locations, Shipping, Markets, B2B companies, Selling plans and Gift cards.",
      };
    }
    const busy = "A migration or sync is already running for this store. Wait for it to finish (see History).";
    if (await getActiveJob(shop)) return { ok: false, error: busy };
    const jobId = await startMigrationJob({
      shop,
      sourceShop,
      mode: "dryrun",
      types: dryTypes,
      limits: {},
    });
    // selected types the item-by-item check can't preview are named, so
    // the merchant doesn't read their absence as "nothing to copy"
    const notChecked = types.filter((t) => !DRY_RUN_TYPES.includes(t));
    return jobId ? { ok: true, started: true, jobId, notChecked } : { ok: false, error: busy };
  }

  try {
    const { admin: source } = await unauthenticated.admin(sourceShop);
    const { admin: target } = await unauthenticated.admin(shop);
    const counts = await previewCounts({ source, target, types });
    return { ok: true, counts, sourceShop };
  } catch (err) {
    console.error(`[preview] ${shop}:`, err?.message || "no answer");
    return {
      ok: false,
      error: "Couldn't read both stores just now. Try again in a few minutes. If it happens again, open ZS Store Sync & Backup on the other store once.",
    };
  }
};

const pageStyles = `
  .zs-root{--zs-font-display:"Fraunces",serif;--zs-font-body:"Hanken Grotesk",sans-serif;--zs-r-sm:10px;--zs-r-md:14px;--zs-r-lg:20px;--zs-shadow-sm:0 1px 2px rgba(58,49,40,.04),0 2px 8px rgba(58,49,40,.05);--zs-shadow-clay:0 10px 30px rgba(169,139,118,.28);font-family:var(--zs-font-body);color:var(--zs-dark);}
  .zs-section-wrap{width:100vw;position:relative;left:50%;right:50%;margin-left:-50vw;margin-right:-50vw;padding:1.5rem;box-sizing:border-box;}
  .zs-wrap{max-width:1400px;margin:0 auto;}
  .zs-sec-eyebrow{font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:var(--zs-clay);margin-bottom:6px;}
  .zs-sec-title{font-family:var(--zs-font-display);font-size:22px;font-weight:600;margin:0 0 4px;}
  .zs-sec-sub{font-size:13px;color:var(--zs-muted);margin:0 0 18px;}
  .zs-card{background:var(--zs-white);border:1px solid var(--zs-border);border-radius:var(--zs-r-lg);padding:1.6rem;box-shadow:var(--zs-shadow-sm);}
  .zs-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}
  .zs-select{padding:12px 14px;border:1px solid var(--zs-border);border-radius:var(--zs-r-sm);font-size:14px;font-family:inherit;background:var(--zs-cream-soft);color:var(--zs-dark);min-width:240px;}
  .zs-chk-row{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0;}
  .zs-chk{font-size:13px;font-weight:600;padding:8px 14px;border:1px solid var(--zs-border);border-radius:20px;cursor:pointer;user-select:none;transition:all .15s;background:none;font-family:inherit;color:inherit;}
  .zs-chk.on{background:var(--zs-clay-soft);border-color:var(--zs-clay);color:var(--zs-clay-deep);}
  .zs-chk.lock{display:inline-flex;align-items:center;gap:5px;border-style:dashed;color:var(--zs-clay-deep);text-decoration:none;}
  .zs-btn{background:var(--zs-clay);color:#fff;border:none;padding:12px 22px;border-radius:var(--zs-r-sm);font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:8px;box-shadow:var(--zs-shadow-clay);}
  .zs-btn:disabled{opacity:.5;cursor:not-allowed;}
  .zs-btn-ghost{background:var(--zs-white);color:var(--zs-clay-deep);border:1px solid var(--zs-border);}
  .zs-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%;}
  .zs-table{width:100%;border-collapse:collapse;margin-top:16px;}
  .zs-table th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--zs-muted);padding:10px 12px;border-bottom:1px solid var(--zs-border);}
  .zs-table td{padding:12px;border-bottom:1px solid var(--zs-border);font-size:14px;}
  .zs-table td.num{font-family:var(--zs-font-display);font-weight:600;}
  .zs-diff{font-size:12px;font-weight:600;color:var(--zs-sage-deep);}
  .zs-nocount{font-size:12.5px;color:var(--zs-muted);font-style:italic;}
  .zs-banner.err{display:flex;gap:9px;align-items:center;background:#fbeaea;color:#9a3412;border:1px solid #f3d2d2;padding:13px 15px;border-radius:var(--zs-r-sm);font-size:13px;margin-top:14px;}
  .zs-spin{animation:zsRot 1s linear infinite;}@keyframes zsRot{to{transform:rotate(360deg);}}
  @keyframes zsFadeUp{from{opacity:0;transform:translateY(10px);}to{opacity:1;transform:translateY(0);}}
  .zs-reveal{animation:zsFadeUp .5s ease forwards;}
`;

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
  { id: "locations", name: "Locations" },
  { id: "shipping", name: "Shipping" },
  { id: "markets", name: "Markets" },
  { id: "b2b", name: "B2B companies" },
  { id: "sellingPlans", name: "Selling plans" },
  { id: "giftCards", name: "Gift cards" },
];

export default function Preview() {
  const t = useT();
  const { connections, allowedTypes, limits, remaining, allowsOverage } = useLoaderData();
  const fetcher = useFetcher();
  const [src, setSrc] = useState(connections[0]?.sourceShop || "");
  const [picked, setPicked] = useState(["products", "collections"]);

  const busy = fetcher.state !== "idle";
  const data = fetcher.data;

  // Dry runs are background jobs; poll like the Migrate page.
  const jobFetcher = useFetcher();
  const jobFetcherRef = useRef(jobFetcher);
  jobFetcherRef.current = jobFetcher;
  // The dry-run job is kept in state: "Compare Counts" submits through the
  // same fetcher and replaces fetcher.data, which must not drop a running job.
  const [dryRun, setDryRun] = useState(null);
  useEffect(() => {
    if (data?.jobId) setDryRun({ jobId: data.jobId, notChecked: data.notChecked || [] });
  }, [data]);
  const jobId = dryRun?.jobId;
  const job = jobId && jobFetcher.data?.job?.id === jobId ? jobFetcher.data.job : null;
  const jobDone = !!job?.finished;
  useEffect(() => {
    if (!jobId || jobDone) return undefined;
    const timer = setInterval(() => {
      if (jobFetcherRef.current.state === "idle") {
        jobFetcherRef.current.load(`/app/jobs/${jobId}`);
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [jobId, jobDone]);

  const toggle = (id) => {
    if (!allowedTypes.includes(id)) return;
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };

  const typeName = (id) => t(TYPES.find((x) => x.id === id)?.name || id);

  return (
    <s-page heading={t("Preview & Compare")} inlineSize="large">
      <style dangerouslySetInnerHTML={{ __html: brandStyles + pageStyles }} />
      <div className="zs-section-wrap">
        <div className="zs-root">
          <div className="zs-wrap zs-reveal">
            <div className="zs-sec-eyebrow">{t("Dry Run")}</div>
            <h2 className="zs-sec-title">{t("Preview & Compare")}</h2>
            <p className="zs-sec-sub">
              {t("See how many items exist in the source vs this store before you migrate. Nothing is changed.")}
            </p>

            <div className="zs-card">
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
                  <div className="zs-row">
                    <select
                      className="zs-select"
                      name="sourceShop"
                      aria-label={t("Source store")}
                      value={src}
                      onChange={(e) => setSrc(e.target.value)}
                    >
                      {connections.map((c) => (
                        <option key={c.sourceShop} value={c.sourceShop}>
                          {c.sourceShop}
                        </option>
                      ))}
                    </select>
                  </div>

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
                        <button
                          type="button"
                          key={ty.id}
                          className={`zs-chk ${picked.includes(ty.id) ? "on" : ""}`}
                          aria-pressed={picked.includes(ty.id)}
                          onClick={() => toggle(ty.id)}
                        >
                          {t(ty.name)}{meta}
                        </button>
                      );
                    })}
                  </div>

                  <input type="hidden" name="types" value={picked.join(",")} />
                  <button className="zs-btn" disabled={busy || picked.length === 0}>
                    {busy ? (
                      <><Loader2 size={15} className="zs-spin" /> {t("Comparing…")}</>
                    ) : (
                      <><Eye size={15} /> {t("Compare Counts")}</>
                    )}
                  </button>
                  <button
                    className="zs-btn zs-btn-ghost"
                    name="intent"
                    value="dryrun"
                    disabled={busy || (jobId && !jobDone) || picked.length === 0}
                    style={{ marginLeft: 8 }}
                  >
                    {t("Check item by item")}
                  </button>
                </fetcher.Form>
              )}

              {jobId && dryRun.notChecked.length > 0 && (
                <p style={{ fontSize: 12.5, color: "var(--zs-muted)", marginTop: 14, lineHeight: 1.55 }}>
                  {t("Not checked item by item (a dry run can't preview them): {types}. They are counted with “Compare Counts” and copied in a real run.", {
                    types: dryRun.notChecked.map(typeName).join(", "),
                  })}
                </p>
              )}

              {jobId && (
                <div style={{ marginTop: 16 }}>
                  <p style={{ fontSize: 13.5, fontWeight: 600 }}>
                    {job?.summary || (job?.finished ? job.error : t("Checking each item — nothing is changed…"))}
                  </p>
                  {job?.logs?.length > 0 && (
                    <div style={{ background: "var(--zs-dark)", color: "#efe7dc", borderRadius: 10, padding: "14px 16px", maxHeight: 280, overflowY: "auto", fontFamily: "monospace", fontSize: 12.5 }}>
                      {job.logs.map((l, i) => <div key={i}>{l}</div>)}
                    </div>
                  )}
                </div>
              )}

              {data?.error && (
                <div className="zs-banner err">
                  <AlertCircle size={16} /> {t(data.error)}
                </div>
              )}

              {data?.ok && data.counts && (
                <div className="zs-table-wrap">
                <table className="zs-table">
                  <thead>
                    <tr>
                      <th>{t("Data Type")}</th>
                      <th>{t("Source ({shop})", { shop: data.sourceShop })}</th>
                      <th>{t("This Store")}</th>
                      <th>{t("Could be new")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(data.counts).map(([type, c]) => {
                      const counted =
                        typeof c.source === "number" &&
                        typeof c.target === "number";
                      return (
                        <tr key={type}>
                          <td>{typeName(type)}</td>
                          {counted ? (
                            <>
                              <td className="num">{c.source}</td>
                              <td className="num">{c.target}</td>
                              <td>
                                {/* Counts can't tell which items match: 20 in the
                                    source and 30 here used to read "+0" even when
                                    all 20 were new. Show the honest range. */}
                                <span className="zs-diff">
                                  {c.target === 0 || c.source === 0
                                    ? `+${c.source}`
                                    : `${Math.max(c.source - c.target, 0)}–${c.source}`}
                                </span>
                              </td>
                            </>
                          ) : (
                            // Shopify exposes no count for this type (or the
                            // scope isn't granted) — say which, rather than
                            // showing three dashes that read as a failure.
                            <td colSpan={3} className="zs-nocount">
                              {c.note === "unavailable" && (type === "orders" || type === "customers")
                                ? t("Count unavailable — needs Protected Customer Data approval")
                                : c.note === "unavailable"
                                ? t("Count unavailable — open ZS Store Sync & Backup on both stores to approve its new permissions (B2B also needs Shopify Plus)")
                                : t("No count API — totals are reported during the run")}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              )}
              {data?.ok && data.counts && (
                <p style={{ fontSize: 12.5, color: "var(--zs-muted)", marginTop: 10, lineHeight: 1.55 }}>
                  {t("Counts alone can't tell which items already exist here, so “Could be new” is a range. “Check item by item” matches each item and tells you exactly what would be created or skipped, without changing anything.")}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
