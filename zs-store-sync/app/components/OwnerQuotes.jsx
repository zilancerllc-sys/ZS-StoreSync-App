// Owner dashboard card: one-time migration quotes stores asked for
// (migration-quote.server.js). Lists every request with its note and status;
// an open one gets a USD price and an optional message, which marks it
// "quoted" and shows it to the store with "Accept & pay". Posts to the owner
// dashboard's own action (app.stores.jsx), which is behind requireOwnerShop.
// Owner-only page, so English only. Uses the dashboard's od-* styles.
import { useState } from "react";
import { useFetcher } from "react-router";

const STATUS_CLASS = { requested: "warn", quoted: "mut", paid: "ok", declined: "bad", cancelled: "mut" };
const day = (iso) => (iso ? String(iso).slice(0, 10) : "—");

function QuoteRow({ q }) {
  const f = useFetcher();
  const [price, setPrice] = useState(q.amount || "");
  const [message, setMessage] = useState(q.message || "");
  const open = q.status === "requested" || q.status === "quoted";
  const busy = f.state !== "idle";
  const result = f.state === "idle" ? f.data : null;
  return (
    <tr>
      <td style={{ whiteSpace: "nowrap" }}>
        <div className="od-shop"><a href={`https://${q.shop}`} target="_blank" rel="noreferrer" style={{ color: "inherit", textDecoration: "none" }}>{q.shop.replace(".myshopify.com", "")}</a></div>
        <div className="od-small">asked {day(q.createdAt)}</div>
      </td>
      <td style={{ maxWidth: 380 }}>
        {q.dataTypes.length > 0 && <div><b>{q.dataTypes.join(", ")}</b></div>}
        {q.note && <div style={{ whiteSpace: "pre-wrap" }}>{q.note}</div>}
        {q.sourceStore && <div className="od-small">other store: {q.sourceStore}</div>}
      </td>
      <td style={{ whiteSpace: "nowrap" }}>
        <span className={`od-chip ${STATUS_CLASS[q.status] || "mut"}`}>{q.status}</span>
        {q.quotedAt && <div className="od-small">quoted {day(q.quotedAt)}</div>}
        {q.paidAt && <div className="od-small">paid {day(q.paidAt)}{q.testCharge ? " (test)" : ""}</div>}
      </td>
      <td>
        {open ? (
          <f.Form method="post" style={{ display: "grid", gap: 6, minWidth: 260 }}>
            <input type="hidden" name="intent" value="quote-price" />
            <input type="hidden" name="id" value={q.id} />
            <label className="od-small" style={{ display: "flex", alignItems: "center", gap: 6 }}>
              USD
              <input name="price" value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" placeholder="149.00"
                className="od-search" style={{ margin: 0, minWidth: 0, width: 110 }} aria-label="Price in US dollars" />
            </label>
            <textarea name="message" value={message} onChange={(e) => setMessage(e.target.value)} maxLength={1000} rows={2}
              placeholder="Optional message to the store" className="od-search" style={{ margin: 0, minWidth: 0, width: "100%", fontFamily: "inherit" }} />
            <div className="od-acts">
              <button type="submit" className="od-btn p" disabled={busy || !price.trim()}>
                {busy && f.formData?.get("intent") === "quote-price" ? "Saving…" : q.status === "quoted" ? "Update quote" : "Send quote"}
              </button>
              <button type="button" className="od-btn" disabled={busy}
                onClick={() => f.submit({ intent: "quote-cancel", id: q.id }, { method: "post" })}>Close</button>
            </div>
          </f.Form>
        ) : (
          <span>{q.amount ? `$${q.amount}` : "—"}{q.message ? <div className="od-small" style={{ whiteSpace: "pre-wrap" }}>{q.message}</div> : null}</span>
        )}
        {result?.message && <div className="od-small" style={{ color: result.ok ? "var(--zs-ok)" : "var(--zs-bad)", marginTop: 4 }}>{result.message}</div>}
      </td>
    </tr>
  );
}

export default function OwnerQuotes({ quotes }) {
  const list = quotes || [];
  const waiting = list.filter((q) => q.status === "requested").length;
  return (
    <div className="od-card">
      <div className="od-card-h">
        <p className="od-card-t">Migration quotes{waiting ? ` · ${waiting} waiting for a price` : ""}</p>
        <span className="od-small">$1 to $5,000, two decimals. The store sees the price in the app and pays through Shopify.</span>
      </div>
      {list.length ? (
        <div style={{ overflowX: "auto" }}>
          <table className="od-table">
            <thead><tr>{["Store", "Wants", "Status", "Price"].map((h) => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>{list.map((q) => <QuoteRow key={q.id} q={q} />)}</tbody>
          </table>
        </div>
      ) : <p className="od-note">No quote requests yet.</p>}
    </div>
  );
}
