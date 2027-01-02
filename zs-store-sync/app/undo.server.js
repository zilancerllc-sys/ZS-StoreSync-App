// ═══════════════════════════════════════
//  ZS Store Sync & Backup — undo a run
//
//  Every run records the gid of each item it created (JobCreatedItem). Undo
//  deletes exactly those from the target store. Items a run updated or skipped
//  were not recorded, so they can't be touched. Before each delete Shopify is
//  asked when the item was created: one that is older than the run is kept.
//  Only ids are stored, in keeping with the app not holding store data.
// ═══════════════════════════════════════
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import { gql, sleep } from "./migrator.server";
import { redactPII } from "./redact.server";
import { refreshingAdmin } from "./lib/refreshing-admin.js";
import { safeLogsJson, startJobHeartbeat } from "./jobs.server";
import { zoneUndoVariables, metafieldUndoVariables, policyUndoVariables, undoOrder, madeSince } from "./lib/undo-gids.js";
import { OPTION_GID_TYPES, optionUndoVariables } from "./lib/market-shipping-core.js";
import { forgetPairsOf } from "./lib/product-links.server.js";
import { undoneGiftCardNote } from "./lib/gift-card-note.js";

export const UNDO_DAYS = 30;
const UNDO_MS = UNDO_DAYS * 24 * 60 * 60 * 1000;

const M_DEL_PRODUCT = `#graphql
  mutation UndoProduct($input: ProductDeleteInput!) {
    productDelete(input: $input, synchronous: true) {
      deletedProductId
      userErrors { field message }
    }
  }`;
const M_DEL_COLLECTION = `#graphql
  mutation UndoCollection($input: CollectionDeleteInput!) {
    collectionDelete(input: $input) {
      deletedCollectionId
      userErrors { field message }
    }
  }`;
const M_DEL_PAGE = `#graphql
  mutation UndoPage($id: ID!) {
    pageDelete(id: $id) {
      deletedPageId
      userErrors { field message }
    }
  }`;
const M_DEL_ARTICLE = `#graphql
  mutation UndoArticle($id: ID!) {
    articleDelete(id: $id) {
      deletedArticleId
      userErrors { field message }
    }
  }`;
const M_DEL_FILE = `#graphql
  mutation UndoFile($fileIds: [ID!]!) {
    fileDelete(fileIds: $fileIds) {
      deletedFileIds
      userErrors { field message }
    }
  }`;
const M_DEL_METAOBJECT = `#graphql
  mutation UndoMetaobject($id: ID!) {
    metaobjectDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;
const M_DEL_BLOG = `#graphql
  mutation UndoBlog($id: ID!) {
    blogDelete(id: $id) {
      deletedBlogId
      userErrors { field message }
    }
  }`;
// Values already on items stay; only the definition goes.
const M_DEL_METAFIELD_DEFINITION = `#graphql
  mutation UndoMetafieldDefinition($id: ID!) {
    metafieldDefinitionDelete(id: $id, deleteAllAssociatedMetafields: false) {
      deletedDefinitionId
      userErrors { field message }
    }
  }`;
const M_DEL_METAOBJECT_DEFINITION = `#graphql
  mutation UndoMetaobjectDefinition($id: ID!) {
    metaobjectDefinitionDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;
// Deleting a metaobject definition deletes every entry of it, so it is only
// removed once it has none left (the run's own entries are undone first).
const Q_METAOBJECT_DEFINITION_ENTRIES = `#graphql
  query UndoMetaobjectDefinitionEntries($id: ID!) {
    metaobjectDefinition(id: $id) { id metaobjectsCount }
  }`;
// Same for a blog: deleting it deletes its posts, so only an empty one goes.
const Q_BLOG_ARTICLES_COUNT = `#graphql
  query UndoBlogArticles($id: ID!) {
    blog(id: $id) { id articlesCount { count } }
  }`;
const M_DEL_CUSTOMER = `#graphql
  mutation UndoCustomer($input: CustomerDeleteInput!) {
    customerDelete(input: $input) {
      deletedCustomerId
      userErrors { field message }
    }
  }`;
const M_DEL_ORDER = `#graphql
  mutation UndoOrder($orderId: ID!) {
    orderDelete(orderId: $orderId) {
      deletedId
      userErrors { field message }
    }
  }`;
const M_DEL_DRAFT = `#graphql
  mutation UndoDraft($input: DraftOrderDeleteInput!) {
    draftOrderDelete(input: $input) {
      deletedId
      userErrors { field message }
    }
  }`;
// A customer segment a discount copy created (removed after the discount,
// which is newer).
const M_DEL_SEGMENT = `#graphql
  mutation UndoSegment($id: ID!) {
    segmentDelete(id: $id) {
      deletedSegmentId
      userErrors { field message }
    }
  }`;
// Discounts still limited to a segment: such a segment is kept. Search
// results can lag behind a discount Undo just removed, so each hit is
// checked again by id.
const Q_SEGMENT_DISCOUNTS = `#graphql
  query UndoSegmentDiscounts($query: String!) {
    discountNodes(first: 5, query: $query) { nodes { id } }
  }`;
const Q_DISCOUNT_STILL_THERE = `#graphql
  query UndoDiscountStillThere($id: ID!) {
    discountNode(id: $id) { id }
  }`;
export async function segmentStillUsed(admin, gid) {
  const num = String(gid).split("?")[0].split("/").pop();
  const d = await gql(admin, Q_SEGMENT_DISCOUNTS, { query: `segment_ids:${num}` });
  let n = 0;
  for (const node of d?.discountNodes?.nodes || []) {
    const still = await gql(admin, Q_DISCOUNT_STILL_THERE, { id: node.id });
    if (still?.discountNode?.id) n++;
  }
  return n;
}

const M_DEL_REDIRECT = `#graphql
  mutation UndoRedirect($id: ID!) {
    urlRedirectDelete(id: $id) {
      deletedUrlRedirectId
      userErrors { field message }
    }
  }`;
const M_DEL_MENU = `#graphql
  mutation UndoMenu($id: ID!) {
    menuDelete(id: $id) {
      deletedMenuId
      userErrors { field message }
    }
  }`;
const M_DEL_CODE_DISCOUNT = `#graphql
  mutation UndoCodeDiscount($id: ID!) {
    discountCodeDelete(id: $id) {
      deletedCodeDiscountId
      userErrors { field message }
    }
  }`;
const M_DEL_AUTO_DISCOUNT = `#graphql
  mutation UndoAutoDiscount($id: ID!) {
    discountAutomaticDelete(id: $id) {
      deletedAutomaticDiscountId
      userErrors { field message }
    }
  }`;

// Gift cards can't be deleted, only deactivated (their balance can't be used).
const M_DEACTIVATE_GIFT_CARD = `#graphql
  mutation UndoGiftCard($id: ID!) {
    giftCardDeactivate(id: $id) {
      giftCard { id }
      userErrors { field message }
    }
  }`;

// After a copied card is deactivated, its [zss-gc-…] markers are changed
// (lib/gift-card-note.js undoneGiftCardNote) so a later migrate copies the
// source card again instead of counting the deactivated copy as copied.
const Q_GIFT_CARD_NOTE = `#graphql
  query UndoGiftCardNote($id: ID!) {
    giftCard(id: $id) { id enabled note }
  }`;

const M_GIFT_CARD_NOTE = `#graphql
  mutation UndoGiftCardMarker($id: ID!, $input: GiftCardUpdateInput!) {
    giftCardUpdate(id: $id, input: $input) {
      giftCard { id }
      userErrors { field message }
    }
  }`;

// → null when done (or nothing to change), else why the marker stayed
async function unmarkUndoneGiftCard(admin, gid) {
  try {
    const d = await gql(admin, Q_GIFT_CARD_NOTE, { id: gid });
    const card = d?.giftCard;
    // only a card that is really deactivated loses its marker: an active copy
    // must keep blocking a second copy of its source card
    if (!card || card.enabled) return card ? "the card is still active" : null;
    const note = undoneGiftCardNote(card.note);
    if (note == null) return null;
    const r = await gql(admin, M_GIFT_CARD_NOTE, { id: gid, input: { note } });
    const errs = r?.giftCardUpdate?.userErrors || [];
    return errs.length ? errs.map((e) => e.message).join("; ") : null;
  } catch (err) {
    return String(err?.message || err).slice(0, 160);
  }
}

const M_DEL_THEME = `#graphql
  mutation UndoTheme($id: ID!) {
    themeDelete(id: $id) {
      deletedThemeId
      userErrors { field message }
    }
  }`;

const M_DEL_PROFILE = `#graphql
  mutation UndoProfile($id: ID!) {
    deliveryProfileRemove(id: $id) {
      job { id }
      userErrors { field message }
    }
  }`;

// A zone added to an existing profile (General) is removed from that profile.
const M_DEL_ZONE = `#graphql
  mutation UndoZone($id: ID!, $profile: DeliveryProfileInput!) {
    deliveryProfileUpdate(id: $id, profile: $profile) {
      profile { id }
      userErrors { field message }
    }
  }`;

// A shipping option added to a market (market-driven shipping) is removed
// through that market.
const M_DEL_MARKET_OPTION = `#graphql
  mutation UndoMarketShippingOption($id: ID!, $input: MarketUpdateInput!) {
    marketUpdate(id: $id, input: $input) {
      market { id }
      userErrors { field message }
    }
  }`;

const M_DEACTIVATE_LOCATION = `#graphql
  mutation UndoLocationOff($locationId: ID!, $key: String!) {
    locationDeactivate(locationId: $locationId) @idempotent(key: $key) {
      location { id }
      userErrors: locationDeactivateUserErrors { field message }
    }
  }`;

const M_DEL_LOCATION = `#graphql
  mutation UndoLocation($locationId: ID!) {
    locationDelete(locationId: $locationId) {
      deletedLocationId
      userErrors: locationDeleteUserErrors { field message }
    }
  }`;

const M_DEL_MARKET = `#graphql
  mutation UndoMarket($id: ID!) {
    marketDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

const M_DEL_CATALOG = `#graphql
  mutation UndoCatalog($id: ID!) {
    catalogDelete(id: $id, deleteDependentResources: true) {
      deletedId
      userErrors { field message }
    }
  }`;

const M_DEL_PRICE_LIST = `#graphql
  mutation UndoPriceList($id: ID!) {
    priceListDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

const M_DEL_WEB_PRESENCE = `#graphql
  mutation UndoWebPresence($id: ID!) {
    webPresenceDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

const M_DEL_COMPANY = `#graphql
  mutation UndoCompany($id: ID!) {
    companyDelete(id: $id) {
      deletedCompanyId
      userErrors { field message }
    }
  }`;

const M_DEL_SELLING_PLAN_GROUP = `#graphql
  mutation UndoSellingPlanGroup($id: ID!) {
    sellingPlanGroupDelete(id: $id) {
      deletedSellingPlanGroupId
      userErrors { field message }
    }
  }`;

const M_DEL_METAFIELD = `#graphql
  mutation UndoMetafield($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields { key }
      userErrors { field message }
    }
  }`;

const M_EMPTY_POLICY = `#graphql
  mutation UndoPolicy($shopPolicy: ShopPolicyInput!) {
    shopPolicyUpdate(shopPolicy: $shopPolicy) {
      shopPolicy { id }
      userErrors { field message }
    }
  }`;

const byId = (id) => ({ id });
const byLocationId = (locationId) => ({ locationId });
// Shopify refuses locationDeactivate without @idempotent (Admin API 2026-04+).
const deactivateVariables = (locationId) => ({
  locationId,
  key: `zs-undo-deactivate-${locationId.split("/").pop()}-${Date.now()}`,
});
const byInputId = (id) => ({ input: { id } });
const fileDelete = [M_DEL_FILE, "fileDelete", (id) => ({ fileIds: [id] })];

// gid type → [mutation, payload root, variables]
const DELETERS = {
  Product: [M_DEL_PRODUCT, "productDelete", byInputId],
  Collection: [M_DEL_COLLECTION, "collectionDelete", byInputId],
  Page: [M_DEL_PAGE, "pageDelete", byId],
  Article: [M_DEL_ARTICLE, "articleDelete", byId],
  Blog: [M_DEL_BLOG, "blogDelete", byId],
  MetafieldDefinition: [M_DEL_METAFIELD_DEFINITION, "metafieldDefinitionDelete", byId],
  MetaobjectDefinition: [M_DEL_METAOBJECT_DEFINITION, "metaobjectDefinitionDelete", byId],
  MediaImage: fileDelete,
  GenericFile: fileDelete,
  Video: fileDelete,
  // fileDelete also takes 3D models and YouTube/Vimeo links, and removes a
  // file from any product it is on (media a sync added to a product)
  Model3d: fileDelete,
  ExternalVideo: fileDelete,
  Segment: [M_DEL_SEGMENT, "segmentDelete", byId],
  Metaobject: [M_DEL_METAOBJECT, "metaobjectDelete", byId],
  Customer: [M_DEL_CUSTOMER, "customerDelete", byInputId],
  Order: [M_DEL_ORDER, "orderDelete", (orderId) => ({ orderId })],
  DraftOrder: [M_DEL_DRAFT, "draftOrderDelete", byInputId],
  UrlRedirect: [M_DEL_REDIRECT, "urlRedirectDelete", byId],
  Menu: [M_DEL_MENU, "menuDelete", byId],
  DiscountCodeNode: [M_DEL_CODE_DISCOUNT, "discountCodeDelete", byId],
  DiscountAutomaticNode: [M_DEL_AUTO_DISCOUNT, "discountAutomaticDelete", byId],
  GiftCard: [M_DEACTIVATE_GIFT_CARD, "giftCardDeactivate", byId],
  OnlineStoreTheme: [M_DEL_THEME, "themeDelete", byId],
  DeliveryProfile: [M_DEL_PROFILE, "deliveryProfileRemove", byId],
  DeliveryZone: [M_DEL_ZONE, "deliveryProfileUpdate", zoneUndoVariables],
  ...Object.fromEntries(OPTION_GID_TYPES.map((t) => [t, [M_DEL_MARKET_OPTION, "marketUpdate", optionUndoVariables]])),
  // a location must be deactivated before it can be deleted
  Location: [M_DEL_LOCATION, "locationDelete", byLocationId, [M_DEACTIVATE_LOCATION, "locationDeactivate", deactivateVariables]],
  Market: [M_DEL_MARKET, "marketDelete", byId],
  MarketCatalog: [M_DEL_CATALOG, "catalogDelete", byId],
  CompanyLocationCatalog: [M_DEL_CATALOG, "catalogDelete", byId],
  PriceList: [M_DEL_PRICE_LIST, "priceListDelete", byId],
  MarketWebPresence: [M_DEL_WEB_PRESENCE, "webPresenceDelete", byId],
  Company: [M_DEL_COMPANY, "companyDelete", byId],
  SellingPlanGroup: [M_DEL_SELLING_PLAN_GROUP, "sellingPlanGroupDelete", byId],
  // store metafields (recorded with owner, namespace and key)
  Metafield: [M_DEL_METAFIELD, "metafieldsDelete", metafieldUndoVariables],
  // store policies a migration filled in (emptied again; policies can't be deleted)
  ShopPolicy: [M_EMPTY_POLICY, "shopPolicyUpdate", policyUndoVariables],
};

const MEDIA_GID_TYPES = new Set(["MediaImage", "Video", "Model3d", "ExternalVideo"]);

export const gidType = (gid) => /^gid:\/\/shopify\/([^/]+)\//.exec(String(gid))?.[1] || "";

// Kinds Shopify gives a creation date for. The others (shipping zones and
// options, metafields and their definitions, policies) are recorded only from
// Shopify's own answer to the create, so the record is the proof.
const DATED = new Set(
  "Product Collection Page Article Blog MetaobjectDefinition MediaImage GenericFile Video Model3d ExternalVideo Segment Metaobject Customer Order DraftOrder UrlRedirect Menu GiftCard OnlineStoreTheme DeliveryProfile Location Market MarketCatalog CompanyLocationCatalog PriceList MarketWebPresence Company SellingPlanGroup".split(" "),
);
const discountDates = (field, kind) =>
  `${field} { ${["Basic", "Bxgy", "FreeShipping", "App"].map((x) => `... on ${kind}${x} { createdAt }`).join(" ")} }`;
const DATE_FIELDS = {
  DiscountCodeNode: discountDates("codeDiscount", "DiscountCode"),
  DiscountAutomaticNode: discountDates("automaticDiscount", "DiscountAutomatic"),
  // a copied order carries this app's own tag, whatever its date says
  Order: "createdAt tags",
};

// Was the item created by a run that began at `since`? → null, or why it is kept.
async function notFromRun(admin, gid, since) {
  const type = gidType(gid);
  const fields = DATE_FIELDS[type] || (DATED.has(type) ? "createdAt" : null);
  if (!fields || !since) return null;
  const id = gid.split("?")[0];
  let node;
  try {
    node = (await gql(admin, `#graphql
  query UndoCreatedAt($id: ID!) { node(id: $id) { ... on ${type} { ${fields} } } }`, { id }))?.node;
  } catch (err) {
    return { error: `Shopify didn't say when it was created (${String(err?.message || err).slice(0, 120)}), so it was kept. Undo again to try once more` };
  }
  if (!node) return null; // gone already: the delete finds the same
  if ((node.tags || []).some((t) => /^zss-order-/.test(t))) return null;
  const createdAt = node.createdAt || (node.codeDiscount || node.automaticDiscount)?.createdAt;
  return madeSince(createdAt, since) ? null : { error: "it was on this store before this run began, so it was kept", older: true };
}

// The merchant or another app may already have removed the item, which is the
// outcome undo wants, so it counts as done rather than as a failure.
const GONE = /not found|does not exist|doesn't exist|can't be found|no longer exists|invalid id/i;

// since: when the run that recorded it began.
// → { ok: true } or { ok: false, error, older? }
export async function deleteCreatedItem(admin, gid, since) {
  const spec = DELETERS[gidType(gid)];
  if (!spec) return { ok: false, error: "this kind of item can't be undone" };
  const [mutation, root, variables, before] = spec;
  const kept = await notFromRun(admin, gid, since);
  if (kept) return { ok: false, ...kept };
  try {
    if (gidType(gid) === "MetaobjectDefinition") {
      const d = await gql(admin, Q_METAOBJECT_DEFINITION_ENTRIES, { id: gid });
      if (!d?.metaobjectDefinition) return { ok: true }; // already gone
      const n = d.metaobjectDefinition.metaobjectsCount || 0;
      if (n > 0) return { ok: false, error: `it still has ${n} entr${n === 1 ? "y" : "ies"}, so it was kept` };
    }
    if (gidType(gid) === "Segment") {
      const n = await segmentStillUsed(admin, gid);
      if (n > 0) return { ok: false, error: `still used by ${n} discount${n === 1 ? "" : "s"}` };
    }
    if (gidType(gid) === "Blog") {
      const d = await gql(admin, Q_BLOG_ARTICLES_COUNT, { id: gid });
      if (!d?.blog) return { ok: true }; // already gone
      const n = d.blog.articlesCount?.count || 0;
      if (n > 0) return { ok: false, error: `it still has ${n} post${n === 1 ? "" : "s"}, so it was kept` };
    }
    if (before) {
      const [bMutation, bRoot, bVariables] = before;
      const b = await gql(admin, bMutation, bVariables(gid));
      const bErrs = b?.[bRoot]?.userErrors || [];
      const bText = bErrs.map((e) => e.message).join("; ");
      // already deactivated is fine; anything else (stock or open orders at
      // the location) stops the delete with Shopify's reason
      if (bErrs.length && !/already|inactive|deactivated/i.test(bText) && !GONE.test(bText)) {
        return { ok: false, error: bText };
      }
    }
    const data = await gql(admin, mutation, variables(gid));
    const errs = data?.[root]?.userErrors || [];
    const text = errs.map((e) => e.message).join("; ");
    if (!errs.length && gidType(gid) === "GiftCard") {
      const why = await unmarkUndoneGiftCard(admin, gid);
      return why
        ? { ok: true, warning: `its note still marks it as a copy (${why}), so a new migrate won't copy its source card again` }
        : { ok: true };
    }
    if (!errs.length || GONE.test(text)) return { ok: true };
    // Shopify deletes only some orders and documents no step that makes a
    // copied one deletable, so say what the merchant can do instead.
    if (gidType(gid) === "Order") {
      return { ok: false, error: `${text} — Shopify doesn't let apps delete this order; archive or cancel it in Orders` };
    }
    return { ok: false, error: text };
  } catch (err) {
    const text = String(err?.message || err).slice(0, 160);
    return GONE.test(text) ? { ok: true } : { ok: false, error: text };
  }
}

// Newest first (lib/undo-gids.js undoOrder): a menu or order created late in
// a run can point at an item created earlier, so it goes before what it
// points at.

// Ids are only useful while undo is offered.
export async function purgeExpiredItems(shop) {
  await db.jobCreatedItem.deleteMany({
    where: { shop, createdAt: { lt: new Date(Date.now() - UNDO_MS) } },
  });
}

// { jobId: items still undoable } for the given shop's jobs
export async function undoableCounts(shop, jobIds) {
  const rows = await db.jobCreatedItem.groupBy({
    by: ["jobId"],
    where: { shop, jobId: { in: jobIds } },
    _count: { _all: true },
  });
  return Object.fromEntries(rows.map((r) => [r.jobId, r._count._all]));
}

// Returns { jobId } or { error }. The error strings are shown through t().
export async function startUndoJob(shop, jobId) {
  const target = await db.migrationJob.findFirst({ where: { id: jobId, shop } });
  if (!target) return { error: "This run can't be undone." };
  if (target.mode === "undo" || target.mode === "restore" || target.status === "running") {
    return { error: "This run can't be undone." };
  }
  if (Date.now() - target.createdAt.getTime() > UNDO_MS) {
    return { error: "Undo is only available for 30 days after a run." };
  }
  const items = await db.jobCreatedItem.count({ where: { jobId, shop } });
  if (!items) return { error: "This run has nothing left to undo." };

  let job;
  try {
    job = await db.migrationJob.create({
      data: {
        shop,
        sourceShop: target.sourceShop,
        targetShop: shop,
        mode: "undo",
        dataTypes: "",
        status: "running",
        startedAt: new Date(),
        undoOfJobId: jobId,
      },
    });
  } catch (err) {
    // the one-running-job-per-shop index
    if (err?.code === "P2002") {
      return { error: "A migration or sync is already running for this store. Wait for it to finish (see History)." };
    }
    throw err;
  }

  runUndo(job.id, target, shop).catch((err) => {
    console.error(`Undo job ${job.id} crashed:`, err);
  });
  return { jobId: job.id };
}

async function runUndo(undoJobId, target, shop) {
  const targetJobId = target.id;
  const logs = [];
  const log = (msg) =>
    logs.push(`[${new Date().toISOString().slice(11, 19)}] ${redactPII(msg)}`);
  let removed = 0;
  let failed = 0;
  let stopped = false;
  // the row is otherwise touched only every 10 items (see startJobHeartbeat)
  const stopHeartbeat = startJobHeartbeat(undoJobId);

  try {
    // refreshes its offline token, which expires after about an hour
    const admin = await refreshingAdmin(() => unauthenticated.admin(shop)).ready();
    const items = undoOrder(
      await db.jobCreatedItem.findMany({ where: { jobId: targetJobId, shop } }),
    );
    log(`Removing ${items.length} item(s) this run created…`);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (i % 10 === 0) {
        const current = await db.migrationJob.findUnique({
          where: { id: undoJobId },
          select: { cancelRequested: true },
        });
        if (current?.cancelRequested) {
          stopped = true;
          break;
        }
        await db.migrationJob.updateMany({
          where: { id: undoJobId, status: "running" },
          data: { logJson: safeLogsJson(logs) },
        });
      }
      const label = `${gidType(item.gid)} ${item.gid.split("?")[0].split("/").pop()}`;
      const result = await deleteCreatedItem(admin, item.gid, target.createdAt);
      if (result.ok) {
        removed++;
        await db.jobCreatedItem.delete({ where: { id: item.id } }).catch(() => {});
        if (gidType(item.gid) === "Product") await forgetPairsOf(db, shop, [item.gid]).catch(() => {});
        // a removed product media is no longer the copy of its source media
        // (MediaLink, kept for sync), so the next sync may add it again
        if (MEDIA_GID_TYPES.has(gidType(item.gid))) {
          const bare = item.gid.split("?")[0];
          await db.mediaLink
            .deleteMany({ where: { shop, targetMediaId: { in: [...new Set([item.gid, bare])] } } })
            .catch(() => {});
        }
        log(`✓ Removed ${label}`);
        if (result.warning) log(`  ⚠ ${label}: ${result.warning}`);
      } else {
        failed++;
        // not this run's: not offered again
        if (result.older) await db.jobCreatedItem.delete({ where: { id: item.id } }).catch(() => {});
        log(`✕ Kept ${label} — ${result.error}`);
      }
      await sleep(150);
    }

    if (stopped) log("Stopped — items not removed yet can still be undone.");
    await db.migrationJob.update({
      where: { id: undoJobId },
      data: {
        status: stopped ? "stopped" : failed ? "partial" : "completed",
        itemCount: removed + failed,
        failedCount: failed,
        summary: `${removed} removed · ${failed} could not be removed`,
        logJson: safeLogsJson(logs),
        finishedAt: new Date(),
      },
    });
  } catch (err) {
    await db.migrationJob
      .update({
        where: { id: undoJobId },
        data: {
          status: "failed",
          error: String(err?.message || err).slice(0, 500),
          logJson: safeLogsJson(logs),
          finishedAt: new Date(),
        },
      })
      .catch(() => {});
  } finally {
    stopHeartbeat();
  }
}
