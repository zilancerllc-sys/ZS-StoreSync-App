// Created-item ids that need more than the gid itself to undo.

// A zone added to an existing shipping profile is recorded as
// "gid://shopify/DeliveryZone/1?profile=<encoded profile gid>", because a zone
// can only be removed through its profile.
export function zoneUndoVariables(gid) {
  const [zone, query = ""] = String(gid).split("?");
  const profile = decodeURIComponent(new URLSearchParams(query).get("profile") || "");
  return { id: profile, profile: { zonesToDelete: [zone] } };
}

// A store metafield this run created: "gid://shopify/Metafield/1?owner=..&ns=..&key=.."
export function metafieldUndoGid(id, ownerId, namespace, key) {
  const q = new URLSearchParams({ owner: ownerId, ns: namespace, key });
  return `${id}?${q.toString()}`;
}

export function metafieldUndoVariables(gid) {
  const q = new URLSearchParams(String(gid).split("?")[1] || "");
  return { metafields: [{ ownerId: q.get("owner") || "", namespace: q.get("ns") || "", key: q.get("key") || "" }] };
}

// A store policy a migration filled in: "gid://shopify/ShopPolicy/1?type=REFUND_POLICY".
// Policies can't be deleted, so Undo empties the body again.
export function policyUndoGid(id, type) {
  return `${id}?${new URLSearchParams({ type }).toString()}`;
}

export function policyUndoVariables(gid) {
  const q = new URLSearchParams(String(gid).split("?")[1] || "");
  return { shopPolicy: { type: q.get("type") || "", body: "" } };
}

// ── Proof that a run made it ────────────────────────────────────────────────
// Shopify's own creation date of the item, against when the run began: what was
// on the store before can't be the run's. (Two minutes for two clocks.)
const CLOCKS_MS = 2 * 60 * 1000;
export function madeSince(createdAt, startedAt) {
  const made = new Date(createdAt || 0).getTime();
  return made > 0 && made >= new Date(startedAt).getTime() - CLOCKS_MS;
}

// ── Undo order ───────────────────────────────────────────────────────────────
// Items are undone newest first, so a child (a discount on a segment, a post
// in a blog, an entry of a metaobject definition, media added to a product)
// goes before the parent it points at. Ids are written in batches, so each
// one is stamped in JS as it is recorded, every stamp at least 1 ms after the
// one before (createdStamp); runs recorded before that share a database time
// per batch, and those ties fall back to the kind of item: children first.
const PARENT_RANK = {
  // things other created items point at: removed last
  MetaobjectDefinition: 9,
  MetafieldDefinition: 9,
  Blog: 8,
  Segment: 8,
  Location: 8,
  Market: 7,
  MarketWebPresence: 7,
  Company: 7,
  DeliveryProfile: 7,
  Customer: 6,
  Product: 5,
  Collection: 5,
  SellingPlanGroup: 5,
  PriceList: 4,
  MarketCatalog: 4,
  CompanyLocationCatalog: 4,
};
const typeOf = (gid) => /^gid:\/\/shopify\/([^/?]+)\//.exec(String(gid))?.[1] || "";
const rankOf = (gid) => PARENT_RANK[typeOf(gid)] || 0;
const timeOf = (d) => (d instanceof Date ? d.getTime() : new Date(d || 0).getTime()) || 0;

export function undoOrder(items) {
  return [...(items || [])].sort(
    (a, b) => timeOf(b.createdAt) - timeOf(a.createdAt) || rankOf(a.gid) - rankOf(b.gid),
  );
}

// () → Date, strictly increasing by at least 1 ms per call
export function createdStamp(now = () => Date.now()) {
  let last = 0;
  return () => {
    last = Math.max(now(), last + 1);
    return new Date(last);
  };
}

// Was `gid` created by StoreSync on `shop` in a run copying from `sourceShop`?
// (JobCreatedItem has no relation to MigrationJob, so its jobIds are checked
// against the store pairing's jobs.) A discount another pairing created on
// this store doesn't count as this pairing's copy. db: the Prisma client.
export async function isCreatedForPairing(db, { shop, sourceShop, gid }) {
  if (!gid) return false;
  const rows = await db.jobCreatedItem.findMany({ where: { shop, gid }, select: { jobId: true }, take: 50 });
  const jobIds = [...new Set(rows.map((r) => r.jobId).filter(Boolean))];
  if (!jobIds.length) return false;
  if (!sourceShop) return true;
  return (await db.migrationJob.count({ where: { id: { in: jobIds }, shop, sourceShop } })) > 0;
}
