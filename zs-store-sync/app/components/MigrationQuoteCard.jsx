import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useT } from "../i18n";
import { QUOTE_DATA_TYPES, NOTE_MAX } from "../lib/migration-quote.js";

/**
 * "Need us to do a full one-time migration?" card.
 *
 * Self-contained like AffiliateReferralCard: loads and saves through
 * /app/migration-quote (routes/app.migration-quote.jsx), so it drops into any
 * page. Shown on Home and on the Plan page; Shopify's payment page returns to
 * the Plan page with ?migration_quote=...&charge_id=..., which this card passes
 * on so the route can confirm the payment with Shopify.
 */
const styles = {
  card: {
    background: "#ffffff",
    border: "1px solid #e3e3e3",
    borderRadius: 12,
    padding: "16px 18px",
    margin: "20px 0",
    fontFamily: "-apple-system, BlinkMacSystemFont, 'San Francisco', 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif",
    color: "#303030",
  },
  title: { fontSize: 14, fontWeight: 650, margin: 0 },
  hint: { fontSize: 13, color: "#616161", margin: "4px 0 12px" },
  row: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" },
  types: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: "6px 12px", margin: "4px 0 12px" },
  check: { display: "flex", alignItems: "center", gap: 6, fontSize: 13, cursor: "pointer" },
  label: { display: "block", fontSize: 13, fontWeight: 600, margin: "10px 0 4px" },
  input: {
    width: "100%",
    maxWidth: 420,
    height: 32,
    padding: "0 10px",
    fontSize: 13,
    border: "1px solid #8a8a8a",
    borderRadius: 8,
    boxSizing: "border-box",
    outlineColor: "#005bd3",
  },
  textarea: {
    width: "100%",
    minHeight: 80,
    padding: "8px 10px",
    fontSize: 13,
    border: "1px solid #8a8a8a",
    borderRadius: 8,
    boxSizing: "border-box",
    fontFamily: "inherit",
    outlineColor: "#005bd3",
  },
  button: {
    height: 32,
    padding: "0 14px",
    fontSize: 13,
    fontWeight: 600,
    color: "#ffffff",
    background: "#303030",
    border: "none",
    borderRadius: 8,
    cursor: "pointer",
  },
  ghost: {
    height: 32,
    padding: "0 14px",
    fontSize: 13,
    fontWeight: 600,
    color: "#303030",
    background: "#ffffff",
    border: "1px solid #c9c9c9",
    borderRadius: 8,
    cursor: "pointer",
  },
  price: { fontSize: 24, fontWeight: 700, margin: "6px 0 2px" },
  message: { fontSize: 13, whiteSpace: "pre-wrap", borderLeft: "3px solid #e3e3e3", padding: "4px 0 4px 10px", margin: "8px 0 12px" },
  error: { fontSize: 13, color: "#8e1f0b", margin: "8px 0 0" },
  ok: { fontSize: 13, color: "#0c5132", margin: "4px 0 0" },
  small: { fontSize: 12, color: "#616161", margin: "8px 0 0" },
};

const day = (iso) => (iso ? String(iso).slice(0, 10) : "");

export default function MigrationQuoteCard() {
  const t = useT();
  const state = useFetcher();
  const act = useFetcher();
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  const [types, setTypes] = useState([]);
  const [note, setNote] = useState("");
  const [store, setStore] = useState("");

  // First load; on the way back from Shopify's payment page pass charge_id on.
  useEffect(() => {
    if (state.state !== "idle" || state.data) return;
    const params = new URLSearchParams(window.location.search);
    const charge = params.get("charge_id");
    state.load(`/app/migration-quote${charge ? `?charge_id=${encodeURIComponent(charge)}` : ""}`);
    if (params.get("migration_quote")) setTimeout(() => ref.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reload after every change; send the merchant to Shopify to approve a charge.
  useEffect(() => {
    if (act.state !== "idle" || !act.data) return;
    if (act.data.confirmationUrl) {
      window.open(act.data.confirmationUrl, "_top");
      return;
    }
    if (act.data.ok) {
      setOpen(false);
      setTypes([]);
      setNote("");
      setStore("");
      state.load("/app/migration-quote");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [act.state, act.data]);

  if (!state.data) return null;
  const q = state.data.quote;
  const busy = act.state !== "idle";
  const busyIntent = busy ? act.formData?.get("intent") : null;
  const post = (intent) => act.submit({ intent, id: q?.id || "" }, { method: "post", action: "/app/migration-quote" });
  const error = act.state === "idle" && act.data && !act.data.ok ? act.data.error : null;
  const toggle = (id) => setTypes((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const canSend = types.length > 0 || note.trim().length > 0;

  const form = (
    <act.Form method="post" action="/app/migration-quote">
      <input type="hidden" name="intent" value="request" />
      <span style={styles.label}>{t("What should we copy?")}</span>
      <div style={styles.types}>
        {QUOTE_DATA_TYPES.map(([id, name]) => (
          <label key={id} style={styles.check}>
            <input type="checkbox" name="types" value={id} checked={types.includes(id)} onChange={() => toggle(id)} />
            {t(name)}
          </label>
        ))}
      </div>
      <label style={styles.label} htmlFor="zs-quote-note">{t("Anything else we should know?")}</label>
      <textarea
        id="zs-quote-note"
        name="note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        maxLength={NOTE_MAX}
        placeholder={t("For example: about 2,000 products with variants, 5,000 customers and their order history.")}
        style={styles.textarea}
      />
      <label style={styles.label} htmlFor="zs-quote-store">{t("The other store's address (if you know it)")}</label>
      <input
        id="zs-quote-store"
        name="sourceStore"
        value={store}
        onChange={(e) => setStore(e.target.value)}
        placeholder="store-name.myshopify.com"
        autoComplete="off"
        maxLength={255}
        style={styles.input}
      />
      <div style={{ ...styles.row, marginTop: 12 }}>
        <button type="submit" disabled={busy || !canSend} style={{ ...styles.button, opacity: busy || !canSend ? 0.55 : 1 }}>
          {busyIntent === "request" ? t("Sending…") : t("Send request")}
        </button>
        <button type="button" onClick={() => setOpen(false)} style={styles.ghost}>{t("Cancel")}</button>
      </div>
    </act.Form>
  );

  let body;
  if (q?.status === "requested") {
    body = (
      <>
        <p style={styles.title}>{t("Your migration quote request")}</p>
        <p style={styles.hint}>{t("Sent on {date}. We'll reply here with a price, usually within one business day.", { date: day(q.createdAt) })}</p>
        <button type="button" disabled={busy} onClick={() => post("cancel")} style={{ ...styles.ghost, opacity: busy ? 0.55 : 1 }}>
          {busyIntent === "cancel" ? t("Withdrawing…") : t("Withdraw request")}
        </button>
      </>
    );
  } else if (q?.status === "quoted") {
    body = (
      <>
        <p style={styles.title}>{t("Your one-time migration quote")}</p>
        <p style={styles.price}>{q.amount} <span style={{ fontSize: 13, fontWeight: 500, color: "#616161" }}>{t("USD, one-time")}</span></p>
        {q.message ? <p style={styles.message}>{q.message}</p> : null}
        <div style={styles.row}>
          <button type="button" disabled={busy} onClick={() => post("accept")} style={{ ...styles.button, opacity: busy ? 0.55 : 1 }}>
            {busyIntent === "accept" ? t("Opening Shopify…") : t("Accept & pay")}
          </button>
          <button type="button" disabled={busy} onClick={() => post("decline")} style={{ ...styles.ghost, opacity: busy ? 0.55 : 1 }}>
            {busyIntent === "decline" ? t("Declining…") : t("Decline")}
          </button>
        </div>
        <p style={styles.small}>{t("You approve the charge on Shopify's page; it is added to your Shopify bill. Nothing is charged until you approve it.")}</p>
      </>
    );
  } else {
    body = (
      <>
        {q?.status === "paid" && (
          <p style={{ ...styles.ok, marginBottom: 10 }} role="status">
            {state.data.justPaid
              ? t("Payment received, thank you! We'll email you within one business day to start your migration.")
              : t("Paid {amount} on {date}. We'll email you about your migration.", { amount: q.amount, date: day(q.paidAt) })}
          </p>
        )}
        <p style={styles.title}>{t("Need us to do a full one-time migration?")}</p>
        <p style={styles.hint}>{t("Tell us what to copy and we'll send you a fixed price. You pay once, through Shopify, and only if you accept.")}</p>
        {open ? form : (
          <button type="button" onClick={() => setOpen(true)} style={styles.button}>{t("Request a quote")}</button>
        )}
      </>
    );
  }

  return (
    <div style={styles.card} ref={ref} id="migration-quote">
      {body}
      {error && <p role="alert" style={styles.error}>{t(error)}</p>}
    </div>
  );
}
