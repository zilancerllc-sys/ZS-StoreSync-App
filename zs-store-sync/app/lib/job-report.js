// app/lib/job-report.js
// One run's log lines → CSV rows [time_utc, data_type, result, message]
// (app/routes/app.job-report[.]csv.jsx).

// A copy / sync / dry run line's mark → result.
const RESULT_BY_MARK = [
  ["✓", "created"],
  ["↻", "updated"],
  ["↪", "skipped"],
  ["✕", "failed"],
  ["⚠", "warning"],
  ["•", "would create"],
];

// Undo lines name the item's kind ("✓ Removed Product 123"); data_type uses
// the same names as a run's sections ("── PRODUCTS ──" → products).
const UNDO_TYPE = {
  Product: "products",
  Collection: "collections",
  Page: "pages",
  Article: "blogposts",
  Blog: "blogposts",
  MetafieldDefinition: "metafields",
  Metafield: "metafields",
  MetaobjectDefinition: "metaobjects",
  Metaobject: "metaobjects",
  MediaImage: "media",
  GenericFile: "files",
  Video: "media",
  Model3d: "media",
  ExternalVideo: "media",
  Segment: "discounts",
  DiscountCodeNode: "discounts",
  DiscountAutomaticNode: "discounts",
  Customer: "customers",
  Order: "orders",
  DraftOrder: "orders",
  UrlRedirect: "redirects",
  Menu: "menus",
  GiftCard: "giftcards",
  OnlineStoreTheme: "theme",
  DeliveryProfile: "shipping",
  DeliveryZone: "shipping",
  Location: "locations",
  Market: "markets",
  MarketCatalog: "markets",
  MarketWebPresence: "markets",
  PriceList: "markets",
  Company: "b2b",
  CompanyLocationCatalog: "b2b",
  SellingPlanGroup: "sellingplans",
  ShopPolicy: "policies",
};

// "✓ Removed Product 123" / "✕ Kept Segment 9 — …" / "⚠ Product 123: …"
const UNDO_LINE = /^(?:(✓) Removed|(✕) Kept|(⚠)) ([A-Za-z0-9]+) \d+\b/;

function undoRow(text) {
  const m = UNDO_LINE.exec(text);
  if (!m) return null;
  const type = UNDO_TYPE[m[4]] || m[4].toLowerCase();
  const result = m[1] ? "removed" : m[2] ? "not removed" : "warning";
  return { type, result };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const secondsOf = (hms) => {
  const [h, mi, se] = hms.split(":").map(Number);
  return (h || 0) * 3600 + (mi || 0) * 60 + (se || 0);
};

// Log lines carry only the UTC time ("[14:03:22]"). The date comes from the
// run's start, moved on a day each time the clock goes backwards (a run that
// passes midnight), so time_utc is a full ISO date-time.
export function reportRows(logs, startedAt) {
  let dataType = "";
  const rows = [];
  let day = Date.UTC(startedAt.getUTCFullYear(), startedAt.getUTCMonth(), startedAt.getUTCDate());
  let lastSec = secondsOf(startedAt.toISOString().slice(11, 19));
  for (const line of logs || []) {
    const m = /^\[(\d{1,2}:\d{2}:\d{2})\] (.*)$/s.exec(line);
    let time = "";
    if (m) {
      const sec = secondsOf(m[1]);
      // An hour of slack: lines are written in order, so a big jump back is midnight.
      if (sec + 3600 < lastSec) day += DAY_MS;
      lastSec = sec;
      time = new Date(day + sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    const text = (m ? m[2] : line).trim();
    const section = /^── (.+) ──$/.exec(text);
    if (section) {
      dataType = section[1].toLowerCase();
      continue;
    }
    // Undo runs have no sections: each line names its item's kind
    const undo = !dataType ? undoRow(text) : null;
    if (undo) {
      rows.push([time, undo.type, undo.result, text]);
      continue;
    }
    let result = RESULT_BY_MARK.find(([mark]) => text.startsWith(mark))?.[1] || "info";
    // "• Would add 2 missing media to …" changes an existing item
    if (result === "would create" && !/^• Would create\b/.test(text)) result = "would change";
    rows.push([time, dataType, result, text]);
  }
  return rows;
}
