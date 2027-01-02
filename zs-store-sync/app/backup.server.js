// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — backups before sync, and restore
//
//  The engine (migrator.server.js) reads what an existing item looks like just
//  before a sync overwrites it; this file keeps those snapshots for 30 days and
//  writes them back on request. See app/lib/backup-core.js for what is kept.
// ═════════════════════════════════════════════════════════════════════════════
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import { gql, sleep } from "./migrator.server";
import { redactPII } from "./redact.server";
import { forgetPairsOf } from "./lib/product-links.server.js";
import { refreshingAdmin } from "./lib/refreshing-admin.js";
import { safeLogsJson, startJobHeartbeat } from "./jobs.server";
import { sourcesFromRuleSet, metafieldDefinitionKey } from "./lib/collection-sources";
import {
  BACKUP_DAYS,
  BACKUP_MAX_ROWS_PER_SHOP,
  encodeSnapshot,
  decodeSnapshot,
  productRestoreInputs,
  collectionRestoreInput,
  pageRestoreInput,
  oldestBackupPerItem,
  articleRestoreInput,
  menuRestoreInput,
  metafieldRestore,
} from "./lib/backup-core.js";

const BACKUP_MS = BACKUP_DAYS * 24 * 60 * 60 * 1000;

// The engine calls this for every item it is about to overwrite.
export function backupWriter(jobId, shop) {
  return async (kind, gid, label, snapshot) => {
    await db.syncBackup.create({
      data: { jobId, shop, kind, gid, label: String(label || "").slice(0, 200), data: encodeSnapshot(snapshot) },
    });
  };
}

// 30 days, and at most BACKUP_MAX_ROWS_PER_SHOP rows per store (oldest go).
export async function purgeOldBackups(shop) {
  await db.syncBackup.deleteMany({
    where: { shop, createdAt: { lt: new Date(Date.now() - BACKUP_MS) } },
  });
  const count = await db.syncBackup.count({ where: { shop } });
  if (count > BACKUP_MAX_ROWS_PER_SHOP) {
    const cut = await db.syncBackup.findMany({
      where: { shop },
      orderBy: { createdAt: "desc" },
      skip: BACKUP_MAX_ROWS_PER_SHOP,
      take: 1,
      select: { createdAt: true },
    });
    if (cut[0]) {
      await db.syncBackup.deleteMany({ where: { shop, createdAt: { lte: cut[0].createdAt } } });
    }
  }
}

// Every store's, once an hour, from the ticker.
let lastGlobalPurge = 0;
export async function purgeAllOldBackups() {
  if (Date.now() - lastGlobalPurge < 60 * 60 * 1000) return;
  lastGlobalPurge = Date.now();
  await db.syncBackup.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - BACKUP_MS) } } });
  // sync's media pairings (MediaLink) a year old are dropped with it: the
  // product media is compared by file name again after that
  await db.mediaLink.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - MEDIA_LINK_MS) } } });
}
const MEDIA_LINK_MS = 365 * 24 * 60 * 60 * 1000;

// { jobId: backups not yet restored }
export async function restorableCounts(shop, jobIds) {
  if (!jobIds.length) return {};
  const rows = await db.syncBackup.groupBy({
    by: ["jobId"],
    where: { shop, jobId: { in: jobIds }, restoredAt: null },
    _count: { _all: true },
  });
  return Object.fromEntries(rows.map((r) => [r.jobId, r._count._all]));
}

const M_PRODUCT_UPDATE = `#graphql
  mutation RestoreProduct($product: ProductUpdateInput!) {
    productUpdate(product: $product) { product { id } userErrors { field message } }
  }`;
const Q_PRODUCT_VARIANT_IDS = `#graphql
  query RestoreVariantIds($id: ID!, $cursor: String) {
    product(id: $id) {
      id
      variants(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } edges { node { id } } }
    }
  }`;
const M_VARIANTS_UPDATE = `#graphql
  mutation RestoreVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
  }`;
const M_COLLECTION_UPDATE = `#graphql
  mutation RestoreCollection($collection: CollectionUpdateInput!) {
    collectionUpdate(collection: $collection) { collection { id } userErrors { field message } }
  }`;
const Q_COLLECTION_SOURCES = `#graphql
  query RestoreColSources($id: ID!) {
    collection(id: $id) {
      id
      sources { id ... on CollectionConditionsSource { inclusion { conditions { __typename } } } }
    }
  }`;
const Q_COLLECTION_IMAGE = `#graphql
  query RestoreColImage($id: ID!) {
    collection(id: $id) { id image { url } }
  }`;
const Q_MF_DEF_ID = `#graphql
  query RestoreMfDefId($identifier: MetafieldDefinitionIdentifierInput!) {
    metafieldDefinition(identifier: $identifier) { id }
  }`;
const Q_SHOP_UNITS = `#graphql
  query RestoreShopUnits { shop { currencyCode weightUnit } }`;
const M_PAGE_UPDATE = `#graphql
  mutation RestorePage($id: ID!, $page: PageUpdateInput!) {
    pageUpdate(id: $id, page: $page) { page { id } userErrors { field message } }
  }`;
const M_METAFIELDS_SET = `#graphql
  mutation RestoreMetafields($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }`;
const M_METAFIELDS_DELETE = `#graphql
  mutation RestoreMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) { userErrors { field message } }
  }`;

const M_ARTICLE_UPDATE = `#graphql
  mutation RestoreArticle($id: ID!, $article: ArticleUpdateInput!) {
    articleUpdate(id: $id, article: $article) { article { id } userErrors { field message } }
  }`;
const M_MENU_UPDATE = `#graphql
  mutation RestoreMenu($id: ID!, $title: String!, $handle: String, $items: [MenuItemUpdateInput!]!) {
    menuUpdate(id: $id, title: $title, handle: $handle, items: $items) { menu { id } userErrors { field message } }
  }`;
const M_POLICY_UPDATE = `#graphql
  mutation RestorePolicy($shopPolicy: ShopPolicyInput!) {
    shopPolicyUpdate(shopPolicy: $shopPolicy) { shopPolicy { id } userErrors { field message } }
  }`;
const M_REDIRECT_UPDATE = `#graphql
  mutation RestoreRedirect($id: ID!, $redirect: UrlRedirectInput!) {
    urlRedirectUpdate(id: $id, urlRedirect: $redirect) { urlRedirect { id } userErrors { field message } }
  }`;

const M_PUBLISH = `#graphql
  mutation RestorePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }`;
const M_UNPUBLISH = `#graphql
  mutation RestoreUnpublish($id: ID!, $input: [PublicationInput!]!) {
    publishableUnpublish(id: $id, input: $input) { userErrors { field message } }
  }`;
const M_COLLECTION_REMOVE_PRODUCTS = `#graphql
  mutation RestoreColRemove($id: ID!, $productIds: [ID!]!) {
    collectionRemoveProducts(id: $id, productIds: $productIds) { userErrors { field message } }
  }`;

const GONE = /not found|does not exist|doesn't exist|can't be found|invalid id/i;
const errs = (list) =>
  (list || []).map((e) => (e.field ? `${[].concat(e.field).join(".")}: ${e.message}` : e.message)).join(" | ").slice(0, 300);

async function restoreMetafields(admin, { set, remove }) {
  const problems = [];
  for (let i = 0; i < set.length; i += 25) {
    const d = await gql(admin, M_METAFIELDS_SET, { metafields: set.slice(i, i + 25) });
    if (d?.metafieldsSet?.userErrors?.length) problems.push(errs(d.metafieldsSet.userErrors));
  }
  for (let i = 0; i < remove.length; i += 25) {
    const d = await gql(admin, M_METAFIELDS_DELETE, { metafields: remove.slice(i, i + 25) });
    if (d?.metafieldsDelete?.userErrors?.length) problems.push(errs(d.metafieldsDelete.userErrors));
  }
  return problems;
}

// → { ok, error?, note? }
export async function restoreOne(admin, row, ctx = {}) {
  const snap = decodeSnapshot(row.data);
  if (row.kind === "product") {
    let cursor = null;
    const ids = [];
    for (let page = 0; page < 20; page++) {
      const d = await gql(admin, Q_PRODUCT_VARIANT_IDS, { id: row.gid, cursor });
      if (!d?.product) return { ok: false, error: "no longer on this store" };
      ids.push(...d.product.variants.edges.map((e) => e.node.id));
      cursor = d.product.variants.pageInfo.hasNextPage ? d.product.variants.pageInfo.endCursor : null;
      if (!cursor) break;
    }
    const { product, variants, metafields } = productRestoreInputs(row.gid, snap, ids);
    let d;
    try {
      d = await gql(admin, M_PRODUCT_UPDATE, { product });
    } catch (err) {
      if (product.category !== null) throw err;
      d = { productUpdate: { userErrors: [{ message: String(err?.message || err) }] } };
    }
    const notes = [];
    // Clearing a category the sync added (category: null) refused: put back
    // everything else rather than nothing, and say the category stayed.
    if (product.category === null && d?.productUpdate?.userErrors?.length) {
      const rest = { ...product };
      delete rest.category;
      d = await gql(admin, M_PRODUCT_UPDATE, { product: rest });
      if (!d?.productUpdate?.userErrors?.length) notes.push("the category the sync set could not be cleared");
    }
    if (d?.productUpdate?.userErrors?.length) return { ok: false, error: errs(d.productUpdate.userErrors) };
    const problems = [];
    for (let i = 0; i < variants.length; i += 250) {
      const v = await gql(admin, M_VARIANTS_UPDATE, { productId: row.gid, variants: variants.slice(i, i + 250) });
      if (v?.productVariantsBulkUpdate?.userErrors?.length) problems.push(errs(v.productVariantsBulkUpdate.userErrors));
    }
    problems.push(...(await restoreMetafields(admin, metafields)));
    const added = ids.length - variants.length;
    return {
      ok: !problems.length,
      error: problems.join(" | ") || undefined,
      note: [added > 0 ? `${added} variant(s) added since the backup were left in place` : null, ...notes].filter(Boolean).join("; ") || undefined,
    };
  }
  if (row.kind === "collection") {
    const { collection, metafields, hadNoImage } = collectionRestoreInput(row.gid, snap);
    let note;
    if (hadNoImage) {
      const ci = await gql(admin, Q_COLLECTION_IMAGE, { id: row.gid }).catch(() => null);
      if (ci?.collection?.image?.url) {
        note = "it had no image before the sync; the image it has now was left in place (remove it in Shopify admin if needed)";
      }
    }
    if (snap.ruleSet?.rules?.length) {
      if (!ctx.units) {
        const u = await gql(admin, Q_SHOP_UNITS);
        ctx.units = { currencyCode: u?.shop?.currencyCode || "USD", weightUnit: u?.shop?.weightUnit || "KILOGRAMS" };
      }
      // A metafield rule's definition is this store's own (the snapshot was
      // read here); an older snapshot without its id is looked up by key.
      // A metaobject value in a rule is already this store's.
      const metafieldDefinitionIds = new Map();
      const metaobjectIds = new Map();
      for (const r of snap.ruleSet.rules) {
        const def = r.conditionObject?.metafieldDefinition;
        if (!def) continue;
        const k = metafieldDefinitionKey(def);
        if (!metafieldDefinitionIds.has(k)) {
          let id = def.id || null;
          if (!id && def.ownerType && def.namespace && def.key) {
            const md = await gql(admin, Q_MF_DEF_ID, {
              identifier: { ownerType: def.ownerType, namespace: def.namespace, key: def.key },
            }).catch(() => null);
            id = md?.metafieldDefinition?.id || null;
          }
          metafieldDefinitionIds.set(k, id);
        }
        const v = String(r.condition || "");
        if (/^gid:\/\/shopify\/Metaobject\//.test(v)) metaobjectIds.set(v, v);
      }
      const built = sourcesFromRuleSet(
        snap.ruleSet,
        snap.title,
        { ...ctx.units, metafieldDefinitionIds, metaobjectIds },
        snap.statusConditions || [],
      );
      if (built.skip) {
        note = [note, `rules not restored: ${built.skip}`].filter(Boolean).join("; ");
      } else {
        const cs = await gql(admin, Q_COLLECTION_SOURCES, { id: row.gid });
        if (!cs?.collection) return { ok: false, error: "no longer on this store" };
        collection.sourcesToDelete = (cs.collection.sources || [])
          .filter((x) => x.inclusion?.conditions?.length)
          .map((x) => x.id);
        collection.sourcesToCreate = built.sources;
      }
    }
    const d = await gql(admin, M_COLLECTION_UPDATE, { collection });
    if (d?.collectionUpdate?.userErrors?.length) return { ok: false, error: errs(d.collectionUpdate.userErrors) };
    const problems = await restoreMetafields(admin, metafields);
    return { ok: !problems.length, error: problems.join(" | ") || undefined, note };
  }
  if (row.kind === "page") {
    const { id, page, metafields } = pageRestoreInput(row.gid, snap);
    const d = await gql(admin, M_PAGE_UPDATE, { id, page });
    if (d?.pageUpdate?.userErrors?.length) return { ok: false, error: errs(d.pageUpdate.userErrors) };
    const problems = await restoreMetafields(admin, metafields);
    return { ok: !problems.length, error: problems.join(" | ") || undefined };
  }
  if (row.kind === "article") {
    const { id, article, metafields } = articleRestoreInput(row.gid, snap);
    const d = await gql(admin, M_ARTICLE_UPDATE, { id, article });
    if (d?.articleUpdate?.userErrors?.length) return { ok: false, error: errs(d.articleUpdate.userErrors) };
    const problems = await restoreMetafields(admin, metafields);
    return { ok: !problems.length, error: problems.join(" | ") || undefined };
  }
  if (row.kind === "menu") {
    const d = await gql(admin, M_MENU_UPDATE, menuRestoreInput(row.gid, snap));
    if (d?.menuUpdate?.userErrors?.length) return { ok: false, error: errs(d.menuUpdate.userErrors) };
    return { ok: true };
  }
  if (row.kind === "policy") {
    const d = await gql(admin, M_POLICY_UPDATE, { shopPolicy: { type: snap.type, body: snap.body } });
    if (d?.shopPolicyUpdate?.userErrors?.length) return { ok: false, error: errs(d.shopPolicyUpdate.userErrors) };
    return { ok: true };
  }
  if (row.kind === "redirect") {
    const d = await gql(admin, M_REDIRECT_UPDATE, { id: row.gid, redirect: { path: snap.path, target: snap.target } });
    if (d?.urlRedirectUpdate?.userErrors?.length) return { ok: false, error: errs(d.urlRedirectUpdate.userErrors) };
    return { ok: true };
  }
  // sales channels a sync switched, and products it added to a collection
  // (this row's gid ends in "?products" then)
  if (row.kind === "placement") {
    const id = row.gid.split("?")[0];
    const input = (ids) => ids.map((publicationId) => ({ publicationId }));
    const problems = [];
    const { published = [], unpublished = [] } = snap.channels || {};
    if (published.length) {
      const d = await gql(admin, M_UNPUBLISH, { id, input: input(published) });
      if (d?.publishableUnpublish?.userErrors?.length) problems.push(errs(d.publishableUnpublish.userErrors));
    }
    if (unpublished.length) {
      const d = await gql(admin, M_PUBLISH, { id, input: input(unpublished) });
      if (d?.publishablePublish?.userErrors?.length) problems.push(errs(d.publishablePublish.userErrors));
    }
    const added = snap.addedProducts || [];
    for (let i = 0; i < added.length; i += 250) {
      const d = await gql(admin, M_COLLECTION_REMOVE_PRODUCTS, { id, productIds: added.slice(i, i + 250) });
      if (d?.collectionRemoveProducts?.userErrors?.length) problems.push(errs(d.collectionRemoveProducts.userErrors));
    }
    return { ok: !problems.length, error: problems.join(" | ") || undefined };
  }
  // store metafields, and metafields a sync's reference pass linked late
  if (row.kind === "shopMetafields" || row.kind === "referenceMetafields") {
    const problems = await restoreMetafields(admin, metafieldRestore(row.gid, snap.metafields));
    return { ok: !problems.length, error: problems.join(" | ") || undefined };
  }
  return { ok: false, error: "unknown backup kind" };
}

// Returns { jobId } or { error } (shown through t()).
export async function startRestoreJob(shop, jobId) {
  const target = await db.migrationJob.findFirst({ where: { id: jobId, shop } });
  if (!target || target.status === "running") return { error: "This run can't be restored." };
  const count = await db.syncBackup.count({ where: { jobId, shop, restoredAt: null } });
  if (!count) return { error: "This run has no backups left to restore." };

  let job;
  try {
    job = await db.migrationJob.create({
      data: {
        shop,
        sourceShop: target.sourceShop,
        targetShop: shop,
        mode: "restore",
        dataTypes: "",
        status: "running",
        startedAt: new Date(),
        restoreOfJobId: jobId,
      },
    });
  } catch (err) {
    if (err?.code === "P2002") {
      return { error: "A migration or sync is already running for this store. Wait for it to finish (see History)." };
    }
    throw err;
  }
  runRestore(job.id, jobId, shop).catch((err) => console.error(`Restore job ${job.id} crashed:`, err));
  return { jobId: job.id };
}

async function runRestore(restoreJobId, targetJobId, shop) {
  const logs = [];
  const log = (msg) => logs.push(`[${new Date().toISOString().slice(11, 19)}] ${redactPII(msg)}`);
  let restored = 0;
  let failed = 0;
  let stopped = false;
  // the row is otherwise touched only every 10 items (see startJobHeartbeat)
  const stopHeartbeat = startJobHeartbeat(restoreJobId);
  try {
    // refreshes its offline token, which expires after about an hour
    const admin = await refreshingAdmin(() => unauthenticated.admin(shop)).ready();
    // A run that touched an item twice kept two backups; only the oldest is
    // the item as it was before the run, so that is the one put back.
    // The snapshots themselves (data) are read one at a time below: a big sync
    // keeps up to 20,000, more than the server's memory holds at once.
    const all = await db.syncBackup.findMany({
      where: { jobId: targetJobId, shop, restoredAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true, shop: true, kind: true, gid: true, label: true },
    });
    const { restore: rows, superseded } = oldestBackupPerItem(all);
    if (superseded.length) {
      await db.syncBackup.updateMany({
        where: { id: { in: superseded.map((r) => r.id) } },
        data: { restoredAt: new Date() },
      });
    }
    log(`Putting back ${rows.length} item(s) as they were before this run…`);
    const ctx = {};
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (i % 10 === 0) {
        const cur = await db.migrationJob.findUnique({ where: { id: restoreJobId }, select: { cancelRequested: true } });
        if (cur?.cancelRequested) {
          stopped = true;
          break;
        }
        await db.migrationJob.updateMany({
          where: { id: restoreJobId, status: "running" },
          data: { logJson: safeLogsJson(logs) },
        });
      }
      const label = `${row.kind === "placement" ? "sales channels / collection products of" : row.kind} ${row.label || row.gid.split("/").pop()}`;
      try {
        // it is what the merchant had before the sync again, and maybe no copy
        // at all: a noted pair must not overwrite it on the next sync
        if (row.kind === "product") await forgetPairsOf(db, row.shop, [row.gid]);
        const kept = await db.syncBackup.findUnique({ where: { id: row.id }, select: { data: true } });
        if (!kept) throw new Error("its backup is no longer kept");
        const r = await restoreOne(admin, { ...row, data: kept.data }, ctx);
        if (r.ok) {
          restored++;
          await db.syncBackup.update({ where: { id: row.id }, data: { restoredAt: new Date() } });
          log(`↻ Restored ${label}`);
        } else if (GONE.test(r.error || "")) {
          failed++;
          log(`✕ Not restored: ${label} — it's no longer on this store`);
        } else {
          failed++;
          log(`✕ Not restored: ${label} — ${r.error}`);
        }
        if (r.note) log(`  ⚠ ${label}: ${r.note}`);
      } catch (err) {
        failed++;
        log(`✕ Not restored: ${label} — ${String(err?.message || err).slice(0, 160)}`);
      }
      await sleep(200);
    }
    if (stopped) log("Stopped — items not restored yet can still be restored.");
    await db.migrationJob.update({
      where: { id: restoreJobId },
      data: {
        status: stopped ? "stopped" : failed ? "partial" : "completed",
        itemCount: restored + failed,
        updatedCount: restored,
        failedCount: failed,
        summary: `${restored} restored · ${failed} not restored`,
        logJson: safeLogsJson(logs),
        finishedAt: new Date(),
      },
    });
  } catch (err) {
    await db.migrationJob
      .update({
        where: { id: restoreJobId },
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
