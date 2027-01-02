import { useState } from "react";
import { useFetcher } from "react-router";
import { AlertCircle } from "lucide-react";
import { useT } from "../i18n";

// Optional fields inside the Migrate and Sync run forms; read on the server by
// productFilterFromForm (app/lib/product-filter.js).
// What the two overwrite-style data types do, shown once they're picked.
// What a sync replaces here for good: nothing of it is kept for a restore.
// Without a paid plan that is true of every type a sync updates.
const NOT_KEPT = { inventory: "Stock levels", metaobjects: "Metaobjects", translations: "Translations", customers: "Customers" };
const KEPT_WHEN_PAID = {
  products: "Products", collections: "Collections", pages: "Pages", blogPosts: "Blog Posts", menus: "Menus",
  redirects: "Redirects", metafields: "Metafields", policies: "Store policies",
};
export function overwrittenForGood(picked, keepsBackups) {
  const names = { ...NOT_KEPT, ...(keepsBackups ? {} : KEPT_WHEN_PAID) };
  return picked.filter((id) => names[id]).map((id) => names[id]);
}
export function OverwriteNote({ picked, keepsBackups, auto = false }) {
  const t = useT();
  const names = overwrittenForGood(picked, keepsBackups).map((n) => t(n)).join(", ");
  if (!names) return null;
  return (
    <div className="zs-banner warn" style={{ marginBottom: 14 }}>
      <AlertCircle size={16} />
      <span>
        {t("This can't be undone for: {types}. What this store has now is replaced by the source store's version, and no copy of it is kept. If you changed any of these on this store only, leave them out.", { types: names })}
        {auto ? ` ${t("This happens again on every automatic run.")}` : ""}
      </span>
    </div>
  );
}

export function NewTypeNotes({ picked }) {
  const t = useT();
  const note = { margin: "8px 0", fontSize: 12.5, color: "#706455" };
  return (
    <>
      {picked.includes("products") && (
        <p style={note}>
          {t("New products show up as drafts for a moment while they are copied. A product whose only match here is a shared SKU (other URL and title) is not copied; it counts as failed, and the run's log says why.")}
        </p>
      )}
      {(picked.includes("orders") || picked.includes("giftCards")) && (
        <p style={note}>
          {t("Orders and gift cards that were copied here from the other store are never copied back to it.")}
        </p>
      )}
      {picked.includes("inventory") && (
        <p style={note}>
          {t("Stock levels replaces the quantity on this store for matching variants. Locations are matched by name.")}
        </p>
      )}
      {picked.includes("giftCards") && (
        <p style={note}>
          {t("Gift cards: each active card with money left becomes a new card here worth its current balance, with the same expiry, note and customer. Shopify doesn't let apps copy the original codes, so the new cards have new codes — send them to your customers, and deactivate the old cards on the source store. No email is sent.")}
        </p>
      )}
      {picked.includes("policies") && (
        <p style={note}>
          {t("Store policies copies the refund, privacy, terms, shipping, contact and other policies. A migration only fills policies this store hasn't written; a sync replaces them.")}
        </p>
      )}
      {picked.includes("translations") && (
        <p style={note}>
          {t("Translations copies every language of the source store: products, options, collections, pages, blogs, metaobjects, metafields, menus and links, store policies, shop SEO, shipping rates, selling plans, notification templates and theme content. Languages missing here are added unpublished. Items whose text isn't the same on both stores are listed in the log.")}
        </p>
      )}
      {picked.includes("locations") && (
        <p style={note}>
          {t("Locations creates the source's locations that this store doesn't have (matched by name) with their address, local pickup and metafields. Your Shopify plan's location limit still applies. Run Stock levels afterwards to copy their stock.")}
        </p>
      )}
      {picked.includes("shipping") && (
        <p style={note}>
          {t("Shipping copies shipping profiles, zones and rates. Zones missing from your General profile are added to it; custom profiles are created with their products. Locations are matched by name, so copy Locations and Products first.")}
        </p>
      )}
      {picked.includes("markets") && (
        <p style={note}>
          {t("Markets copies region markets with their countries, currency, tax display, language subfolders and price lists. Your home market stays as it is, and domains can't be moved between stores.")}
        </p>
      )}
      {picked.includes("b2b") && (
        <p style={note}>
          {t("B2B companies copies companies, their locations, payment terms, contacts and catalogs. Shopify allows B2B only on Shopify Plus stores. Contacts are linked to customers with the same email, so copy Customers first.")}
        </p>
      )}
      {picked.includes("sellingPlans") && (
        <div style={note}>
          <p style={{ margin: "0 0 6px" }}>
            {t("Selling plans copies subscription, pre-order and try-before-you-buy plans and attaches them to the same products here. The copied plans belong to ZS Store Sync & Backup, which doesn't charge renewals or remaining balances.")}
          </p>
          <label style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
            <input type="checkbox" name="sellingPlansAck" />
            <span>
              {t("I understand: also copy plans that charge customers after checkout. My subscription app will manage billing on this store.")}
            </span>
          </label>
        </div>
      )}
    </>
  );
}

// Search the source store and tick exact products.
function ProductPicker({ sourceShop, input }) {
  const t = useT();
  const search = useFetcher();
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState([]);
  // No source store picked yet: nothing to search (the loader has nothing to read).
  const find = () => {
    if (!sourceShop || search.state !== "idle") return;
    search.load(`/app/source-products?source=${encodeURIComponent(sourceShop)}&q=${encodeURIComponent(q)}`);
  };
  const toggle = (p) =>
    setPicked((list) =>
      list.some((x) => x.id === p.id) ? list.filter((x) => x.id !== p.id) : [...list, p].slice(0, 50),
    );
  const results = search.data?.products || [];
  const rows = [...picked, ...results.filter((r) => !picked.some((p) => p.id === r.id))];

  return (
    <div style={{ marginTop: 12 }}>
      <input type="hidden" name="filterIds" value={picked.map((p) => p.id).join(",")} />
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
        {t("Pick exact products (up to 50)")}
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          aria-label={t("Search by title")}
          placeholder={t("Search by title")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              find();
            }
          }}
          style={{ ...input, flex: "1 1 200px" }}
        />
        <button
          type="button"
          className="zs-btn zs-btn-ghost"
          disabled={!sourceShop || search.state !== "idle"}
          onClick={find}
        >
          {t("Search")}
        </button>
      </div>
      {rows.length > 0 && (
        <div style={{ marginTop: 8, maxHeight: 200, overflowY: "auto" }}>
          {rows.map((p) => (
            <label key={p.id} style={{ display: "flex", gap: 8, padding: "4px 0", fontSize: 13 }}>
              <input
                type="checkbox"
                checked={picked.some((x) => x.id === p.id)}
                onChange={() => toggle(p)}
              />
              {p.title}
            </label>
          ))}
        </div>
      )}
      {search.data?.error && (
        <p role="alert" style={{ margin: "8px 0 0", fontSize: 12.5, color: "#b42318" }}>{t(search.data.error)}</p>
      )}
      {search.data && !search.data.error && results.length === 0 && (
        <p style={{ margin: "8px 0 0", fontSize: 12.5, color: "#706455" }}>{t("No products found.")}</p>
      )}
    </div>
  );
}

export function ProductFilterFields({ sourceShop }) {
  const t = useT();
  const field = { display: "flex", flexDirection: "column", gap: 4, fontSize: 12, fontWeight: 600 };
  const input = {
    padding: "9px 11px",
    border: "1px solid #e4dccf",
    borderRadius: 8,
    fontSize: 13,
    fontFamily: "inherit",
    background: "#fff",
    minWidth: 0,
  };

  return (
    <details style={{ margin: "12px 0", fontSize: 13 }}>
      <summary style={{ cursor: "pointer", fontWeight: 600 }}>
        {t("Only copy some products (optional)")}
      </summary>
      <p style={{ margin: "8px 0 10px", fontSize: 12.5, color: "#706455" }}>
        {t("Products must match every field you fill in. Leave all blank to copy all products. Applies to this run only.")}
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
        <label style={field}>
          {t("Tag")}
          <input name="filterTag" maxLength={100} style={input} />
        </label>
        <label style={field}>
          {t("Vendor")}
          <input name="filterVendor" maxLength={100} style={input} />
        </label>
        <label style={field}>
          {t("Product type")}
          <input name="filterType" maxLength={100} style={input} />
        </label>
        <label style={field}>
          {t("Status")}
          <select name="filterStatus" defaultValue="" style={input}>
            <option value="">{t("Any status")}</option>
            <option value="active">{t("Active")}</option>
            <option value="draft">{t("Draft")}</option>
            <option value="archived">{t("Archived")}</option>
          </select>
        </label>
      </div>
      {/* Keyed by source store: products picked from store A must never be sent with a run from store B. */}
      <ProductPicker key={sourceShop || ""} sourceShop={sourceShop} input={input} />
    </details>
  );
}
