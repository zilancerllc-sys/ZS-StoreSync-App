// ─────────────────────────────────────────────────────────────────────────────
//  ZS Store Sync & Backup — Migration engine
//
//  Pulls data from a SOURCE Shopify store and creates/updates it in a TARGET
//  store. Nothing is persisted on our servers (pass-through). Duplicates are
//  detected by querying the target store live (by SKU / handle), so we don't
//  need to keep a mapping database.
//
//  Usage (from an action):
//    import { unauthenticated } from "./shopify.server";
//    const { admin: source } = await unauthenticated.admin(sourceShop);
//    const { admin: target } = await unauthenticated.admin(targetShop);
//    const result = await runMigration({ source, target, types, mode, onLog });
// ─────────────────────────────────────────────────────────────────────────────

import { randomUUID } from "node:crypto";
import { policyUndoGid, metafieldUndoGid, madeSince } from "./lib/undo-gids.js";
import { Buffer } from "node:buffer";
import { customerRef } from "./redact.server";
import {
  sourcesFromRuleSet,
  metafieldDefinitionKey,
  statusConditionsFromSources,
} from "./lib/collection-sources";
import { textImages as textImageCopier, textImageKey } from "./lib/text-images.js";
import { runProgress, itemKey } from "./lib/run-progress.js";
import { completeProduct, mediaInputs, chunk, MAX_VARIANTS } from "./lib/product-paging.js";
import { variantSellingFields } from "./lib/variant-selling.js";
import { sameSku } from "./lib/sku-match.js";
import { pageRest, loadOnce } from "./lib/paging.js";
import { classifyGqlError, TRANSIENT_RETRIES, transientDelayMs, isMutation, isSafeToResendMutation } from "./lib/gql-errors.js";
import { orderCreateInput, orderFallbackInput, draftOrderInput, refundedQuantities, needsRefundRead } from "./lib/order-input.js";
import { customerCreateFields, customerUpdateFields, consentOptOuts } from "./lib/customer-input.js";
import {
  metaobjectDefinitionExtras,
  metaobjectEntryCapabilities,
  metafieldDefinitionExtras,
} from "./lib/definition-input.js";
import {
  collectRedeemCodeNodes,
  usableCodes,
  missingCodeBatches,
  topUpCodeBatches,
  codeReadCapped,
  MAX_CODES_READ,
  shippingDestinationInput,
  bxgyEffectInput,
} from "./lib/discount-codes.js";
import {
  isRestrictedContext,
  marketContextInput,
  contextGuard,
  topUpAllowed,
  codesNeedChecking,
  newestFromReversedPage,
  newCodesMissing,
  existingCodeCandidates,
  subscriptionGets,
  subscriptionRetryInputs,
  segmentFate,
} from "./lib/discount-context.js";
import { productsWithSku, decideSkuMatch, sameContents, matchVariants } from "./lib/product-match.js";
import { segmentStillUsed } from "./undo.server.js";
import { giftCardNote, giftCardMarks } from "./lib/gift-card-note.js";
import { pickUploadSource, mediaName, mediaToAdd, variantMediaLinks, pairAddedMedia } from "./lib/media-plan.js";
import { makeDryRunPlan, DRY_RUN_BLOCKED, countsAsModuleFailure } from "./lib/dry-run-plan.js";
import { makeWarnOnce } from "./lib/warn-once.js";
import { inputUnchanged, metafieldsOf, PRODUCT_FIELDS, COLLECTION_FIELDS, ARTICLE_FIELDS, BLOG_FIELDS } from "./lib/sync-unchanged.js";
import { mediaFailures, mediaTimeouts, mediaFailureKey } from "./lib/media-failures.js";
import { isTimeoutTransferError, TIMEOUTS_BEFORE_FAILURE } from "./lib/transfer-slots.js";
import { rehostMedia } from "./media-transfer.server.js";
import { writeKind } from "./lib/item-writes.js";
import { channelPlan } from "./lib/channel-mirror.js";
import {
  isCustomizationFile,
  fileTooBig,
  themeReferences,
  appBlockHandles,
  isThemeApprovalError,
  buildZip,
  copyName,
  LIMITS as THEME_LIMITS,
} from "./lib/theme-core.js";
import { priceFieldsFor, ruleIsActive, currencyDecimals } from "./lib/price-rules.js";
import {
  productSnapshot,
  productWouldChange,
  collectionSnapshot,
  collectionWouldChange,
  pageSnapshot,
  pageWouldChange,
  articleSnapshot,
  articleWouldChange,
  menuSnapshot,
  metafieldBefore,
  collectionImageNeeded,
  redirectUnchanged,
} from "./lib/backup-core.js";
import {
  migrateLocations,
  migrateShipping,
  shippingCount,
  migrateMarkets,
  migrateB2B,
  migrateSellingPlans,
} from "./migrator-more.server.js";
import {
  TRANSLATION_TYPES,
  TRANSLATION_ORDER,
  bestDigestMatch,
  menuLinkPaths,
  translationsToRegister,
} from "./lib/translation-match.js";
import { remapReferenceList, isShopGid, typeStats, stockItemAllowed } from "./lib/reference-remap.js";
import { keepGoodMetafields, metafieldErrorIndexes, mentionsMetafields } from "./lib/metafield-errors.js";
import { missingAddresses, defaultAddressIndex } from "./lib/address-diff.js";
import { renamedCopyKey } from "./lib/file-renamed-copy.js";
import { accountItemPool, accountItemInput, takeAccountItem } from "./lib/menu-account-items.js";
import { automaticDiscountDecision } from "./lib/discount-dedupe.js";
import { sameDraftLines } from "./lib/draft-match.js";
import { isSalesChannelPublication } from "./lib/publication-filter.js";
import { updateIsBilled } from "./lib/sync-billing.js";

// Namespaces (metafields) and types (metaobjects) that Shopify or another app
// owns. They already exist on every store and creating them is always refused
// — "Not authorized. This type is reserved for use by another application."
// Attempting them turned otherwise-clean runs into "partial" and put errors in
// the log that no merchant can act on.
//   app / app--*      another app's private namespace
//   global            legacy reserved namespace (SEO keys live here)
//   shopify / shopify--*  Shopify's own standard definitions, e.g.
//                     shopify--color-pattern, shopify--flavor
function isReservedNamespace(value) {
  const s = String(value || "");
  return (
    s === "app" ||
    s.startsWith("app--") ||
    s === "global" ||
    s === "shopify" ||
    s.startsWith("shopify--")
  );
}

// ── GraphQL helper with basic throttle/retry handling ────────────────────────
async function gql(admin, query, variables = {}) {
  let attempt = 0;
  let transientTries = 0;
  let refreshed = false;
  // simple retry loop for THROTTLED / transient errors
  for (;;) {
    attempt++;
    let json;
    try {
      const res = await admin.graphql(query, { variables });
      json = await res.json();
    } catch (err) {
      // The Shopify client throws GraphqlQueryError for any 200 response that
      // carries GraphQL errors, so THROTTLED never reaches the json check
      // below — it has to be caught here, or one throttle aborts a whole run.
      const kind = classifyGqlError(err);
      if (kind === "throttled" && attempt < 6) {
        await sleep(1000 * attempt);
        continue;
      }
      if (kind === "throttled") {
        throw new Error("GraphQL throttled: rate limit not recovering.");
      }
      // 401 mid-run: the offline token expired. Get a fresh client once.
      if (kind === "auth" && !refreshed && typeof admin.refresh === "function") {
        refreshed = true;
        await admin.refresh();
        continue;
      }
      // Shopify 5xx, timeouts, dropped connections: retry with backoff.
      // A mutation is only resent when it surely never ran (no duplicates).
      if (
        kind === "transient" &&
        transientTries < TRANSIENT_RETRIES &&
        (!isMutation(query) || isSafeToResendMutation(err))
      ) {
        transientTries++;
        await sleep(transientDelayMs(transientTries));
        continue;
      }
      throw err;
    }

    const hasThrottledError = json?.errors?.some?.(
      (e) => e?.extensions?.code === "THROTTLED",
    );
    const lowBudget =
      json?.extensions?.cost?.throttleStatus?.currentlyAvailable < 50;

    if (hasThrottledError || lowBudget) {
      if (hasThrottledError && attempt >= 6) {
        // out of retries with no data — surface it instead of returning null
        throw new Error("GraphQL throttled: rate limit not recovering.");
      }
      if (attempt < 6) {
        // back off proportional to attempt
        await sleep(800 * attempt);
        if (hasThrottledError) continue;
      }
      // lowBudget with data present: fall through and return what we have
    }

    if (json?.errors) {
      throw new Error(
        "GraphQL error: " + JSON.stringify(json.errors).slice(0, 500),
      );
    }

    return json.data;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Render EVERY userError with its field path. Logging only errors[0].message
// hid which field Shopify actually objected to, which made "not syncing"
// reports impossible to diagnose from the job log.
function errText(errs) {
  return (errs || [])
    .slice(0, 4)
    .map((e) => {
      const f = Array.isArray(e.field) ? e.field.join(".") : e.field;
      return f ? `${f}: ${e.message}` : e.message;
    })
    .join(" | ")
    .slice(0, 400);
}

// A create refused because the item is already on this store (customer email,
// redirect path, handle…) — a skip, not a failure.
function isAlreadyTaken(errs) {
  return /already (been )?taken|already exists|has already been/i.test(errText(errs));
}

// Quote a value for use in a Shopify search query (`sku:"..."`) so spaces,
// quotes and backslashes can't break the query or false-match other fields.
function qv(value) {
  return `"${String(value).replace(/[\\"]/g, "\\$&")}"`;
}

// A create/update whose input carries `metafields`: one metafield this store
// won't take rejects the whole write. Retry without only the offending ones
// (named by index in userErrors, lib/metafield-errors.js); if they can't be
// pinned down, or the retry still fails, send it once more with no metafields.
//   send(input) → Promise<{ data, errs }>
//   skip(errs)  → true when the errors are about something else (no retry)
// → { data, errs, input } of the last attempt
async function sendDroppingBadMetafields(ctx, label, input, send, { skip } = {}) {
  let r = await send(input);
  if (!r.errs?.length || !input.metafields?.length || skip?.(r.errs)) return { ...r, input };
  ctx.onLog(`  ⚠ ${label}: metafields rejected — ${errText(r.errs)}`);
  const kept = keepGoodMetafields(input.metafields, r.errs);
  if (kept?.length) {
    const next = { ...input, metafields: kept };
    r = await send(next);
    if (!r.errs?.length) {
      ctx.onLog(`  ⚠ ${label}: ${input.metafields.length - kept.length} metafield(s) left out, the other ${kept.length} copied`);
      return { ...r, input: next };
    }
  }
  const { metafields, ...noMf } = input;
  void metafields;
  r = await send(noMf);
  if (!r.errs?.length) ctx.onLog(`  ⚠ ${label}: copied without its metafields`);
  return { ...r, input: noMf };
}

// metafieldsSet is atomic: one bad entry in a batch discards the whole batch.
// Entries the userErrors point at (by index) are dropped and the rest resent;
// errors that can't be pinned to an entry fall back to one entry per call.
//   list: MetafieldsSetInput[] (extra keys stripped by `shape`)
// → { written: [{ m, id }], failed: [{ m, message }] }
async function metafieldsSetDroppingBad(ctx, mutation, list, shape = (m) => m) {
  const written = [];
  const failed = [];
  const sendList = async (items) => {
    const d = await gql(ctx.target, mutation, { metafields: items.map(shape) });
    return { errs: d?.metafieldsSet?.userErrors || [], set: d?.metafieldsSet?.metafields || [] };
  };
  const take = (items, set) => {
    const ids = new Map(set.map((x) => [`${x.namespace}.${x.key}.${x.owner?.id || ""}`, x.id]));
    const byKey = new Map(set.map((x) => [`${x.namespace}.${x.key}`, x.id]));
    for (const m of items) {
      written.push({ m, id: ids.get(`${m.namespace}.${m.key}.${m.ownerId}`) || byKey.get(`${m.namespace}.${m.key}`) || null });
    }
  };
  let rest = list;
  for (let round = 0; round < 3 && rest.length; round++) {
    const { errs, set } = await sendList(rest);
    if (!errs.length) {
      take(rest, set);
      return { written, failed };
    }
    const { indexes, located } = metafieldErrorIndexes(errs);
    if (!located || [...indexes].some((i) => i >= rest.length)) break;
    const msg = (i) => errText(errs.filter((e) => metafieldErrorIndexes([e]).indexes.has(i)));
    for (const i of indexes) failed.push({ m: rest[i], message: msg(i) });
    rest = rest.filter((_, i) => !indexes.has(i));
  }
  // errors not tied to one entry, or still failing: one at a time
  for (const m of rest) {
    try {
      const { errs, set } = await sendList([m]);
      if (errs.length) failed.push({ m, message: errText(errs) });
      else take([m], set);
    } catch (err) {
      failed.push({ m, message: String(err.message).slice(0, 100) });
    }
  }
  return { written, failed };
}

// ── Generic paginated fetch over a connection ────────────────────────────────
export { gql, sleep, fetchAll, errText, qv, metafieldsInput, mapGid, findOnTarget, isReservedNamespace, targetCustomerIdByEmail, variantSignature };

// Thrown between two pages when the merchant pressed Stop; not a failure.
class RunStopped extends Error {
  constructor() {
    super("stopped");
    this.stopped = true;
  }
}

// keep: what to hold on to of each item (a long list in little memory)
async function fetchAll(admin, query, rootKey, variables = {}, onPage, keep = (node) => node) {
  let cursor = null;
  const all = [];
  do {
    // admin.shouldStop: only the run's source store has it. A list that
    // belongs to one item (read by id) is finished, so the item is too.
    if (cursor && admin.shouldStop?.() && variables.id == null) throw new RunStopped();
    const data = await gql(admin, query, { ...variables, cursor });
    const conn = data?.[rootKey];
    const edges = conn?.edges ?? [];
    for (const e of edges) all.push(keep(e.node));
    if (onPage) await onPage(all.length);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (cursor) await sleep(250); // gentle pacing
  } while (cursor);
  return all;
}

// ═════════════════════════════════════════════════════════════════════════════
//  ONLINE STORE PUBLISHING
//
//  productCreate / collectionCreate publish to no sales channel, so migrated
//  items existed in the admin but were invisible on the storefront. Needs the
//  write_publications scope; without it we log once and carry on unpublished.
// ═════════════════════════════════════════════════════════════════════════════
const Q_PUBLICATIONS = `#graphql
  query Publications($cursor: String) {
    publications(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name catalog { __typename } } }
    }
  }`;

// This store's sales-channel publications, every page. Market and B2B catalog
// publications are left out: they are not channels, and mirroring must never
// unpublish a product from a market or a company's catalog.
async function salesChannelPublications(ctx) {
  const all = await fetchAll(ctx.target, Q_PUBLICATIONS, "publications");
  return all.filter(isSalesChannelPublication);
}

const M_PUBLISHABLE_PUBLISH = `#graphql
  mutation Publish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`;

async function getOnlineStorePublicationId(ctx) {
  if (ctx._onlineStorePub !== undefined) return ctx._onlineStorePub;
  ctx._onlineStorePub = null;
  try {
    const pub = (await salesChannelPublications(ctx)).find((n) => n.name === "Online Store");
    ctx._onlineStorePub = pub?.id || null;
  } catch {
    /* scope not granted — handled below */
  }
  if (!ctx._onlineStorePub) {
    ctx.onLog(
      "  ⚠ Created items can't be published to the Online Store yet — open ZS Store Sync & Backup on this store to approve the new permission, or publish them in Shopify admin.",
    );
  }
  return ctx._onlineStorePub;
}

const Q_SOURCE_CHANNELS = `#graphql
  query SourceChannels($id: ID!) {
    node(id: $id) {
      ... on Product { resourcePublications(first: 250, onlyPublished: true) { nodes { publication { name } } } }
      ... on Collection { resourcePublications(first: 250, onlyPublished: true) { nodes { publication { name } } } }
    }
  }`;

const M_PUBLISHABLE_UNPUBLISH = `#graphql
  mutation Unpublish($id: ID!, $input: [PublicationInput!]!) {
    publishableUnpublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`;

async function targetPublications(ctx) {
  if (ctx._targetPubs !== undefined) return ctx._targetPubs;
  ctx._targetPubs = null;
  try {
    ctx._targetPubs = await salesChannelPublications(ctx);
  } catch {
    /* scope not granted: fall back to the Online Store only */
  }
  return ctx._targetPubs;
}

// ── sync of an item already here: unchanged? (lib/sync-unchanged.js) ──────
const TARGET_MF_PAGE = "metafields(first: 250) { nodes { namespace key type value } }";
const Q_TARGET_PRODUCT_FIELDS = `#graphql
  query TargetProductFields($id: ID!) {
    product(id: $id) {
      title handle descriptionHtml vendor productType tags status templateSuffix requiresSellingPlan
      category { id }
      seo { title description }
      ${TARGET_MF_PAGE}
    }
  }`;
const Q_TARGET_COLLECTION_FIELDS = `#graphql
  query TargetCollectionFields($id: ID!) {
    collection(id: $id) {
      title handle descriptionHtml templateSuffix sortOrder
      seo { title description }
      ${TARGET_MF_PAGE}
    }
  }`;
const Q_TARGET_ARTICLE_FIELDS = `#graphql
  query TargetArticleFields($id: ID!) {
    article(id: $id) {
      title handle body summary tags isPublished templateSuffix publishedAt
      author { name }
      ${TARGET_MF_PAGE}
    }
  }`;
const Q_TARGET_BLOG_FIELDS = `#graphql
  query TargetBlogFields($id: ID!) {
    blog(id: $id) {
      title commentPolicy templateSuffix
      ${TARGET_MF_PAGE}
    }
  }`;
const UNCHANGED_KINDS = {
  product: [Q_TARGET_PRODUCT_FIELDS, PRODUCT_FIELDS, (n) => ({ ...n, category: n.category?.id ?? null })],
  collection: [Q_TARGET_COLLECTION_FIELDS, COLLECTION_FIELDS, (n) => n],
  article: [Q_TARGET_ARTICLE_FIELDS, ARTICLE_FIELDS, (n) => ({ ...n, publishDate: n.publishedAt })],
  blog: [Q_TARGET_BLOG_FIELDS, BLOG_FIELDS, (n) => n],
};

// true when every field of `input` already has that value on the target item
// (the update is skipped); false when anything differs or can't be read.
async function syncUnchanged(ctx, kind, id, input) {
  const [query, fields, shape] = UNCHANGED_KINDS[kind];
  try {
    const d = await gql(ctx.target, query, { id });
    const node = d?.[kind];
    if (!node) return false;
    return inputUnchanged(input, { ...shape(node), metafields: metafieldsOf(node.metafields) }, fields);
  } catch {
    return false;
  }
}

// The publication ids a product or collection of this store is published on,
// every page; null when they can't be read.
const Q_TARGET_CHANNELS = `#graphql
  query TargetChannels($id: ID!, $cursor: String) {
    node(id: $id) {
      ... on Product { resourcePublications(first: 250, after: $cursor, onlyPublished: true) { pageInfo { hasNextPage endCursor } nodes { publication { id } } } }
      ... on Collection { resourcePublications(first: 250, after: $cursor, onlyPublished: true) { pageInfo { hasNextPage endCursor } nodes { publication { id } } } }
    }
  }`;

async function targetPublishedIds(ctx, targetId) {
  try {
    const on = new Set();
    let cursor = null;
    for (let page = 0; page < 20; page++) {
      const d = await gql(ctx.target, Q_TARGET_CHANNELS, { id: targetId, cursor });
      const conn = d?.node?.resourcePublications;
      if (!conn) return null;
      for (const n of conn.nodes || []) if (n.publication?.id) on.add(n.publication.id);
      cursor = conn.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
      if (!cursor) return on;
    }
    return null; // more pages than read: can't tell
  } catch {
    return null;
  }
}

// Put a created/updated product or collection on the same sales channels as
// the source item (by channel name), and take it off the others. If either
// store won't tell us its channels, fall back to the Online Store rule.
// → how many channel changes were sent (the fallback's publish isn't counted:
// it changes nothing when the item is already on the Online Store)
// What mirrorChannels will change on an item already here, for the backup taken
// before it: { published: [ids], unpublished: [ids] }, or null for nothing.
// What was read is kept for mirrorChannels, so it isn't read twice and only
// what is in the backup is changed.
async function plannedChannelChanges(ctx, sourceId, targetId, publishedFallback) {
  const read = (ctx._channelsRead = { targetId, names: null, on: null });
  try {
    const nodes = (await gql(ctx.source, Q_SOURCE_CHANNELS, { id: sourceId }))?.node?.resourcePublications?.nodes;
    if (Array.isArray(nodes)) read.names = nodes.map((n) => n.publication?.name).filter(Boolean);
  } catch {
    /* source can't read publications */
  }
  const pubs = read.names ? await targetPublications(ctx) : null;
  if (!pubs?.length) {
    // mirrorChannels then only puts it on the Online Store
    const shop = publishedFallback ? await getOnlineStorePublicationId(ctx) : null;
    if (!shop) return null;
    read.on = await targetPublishedIds(ctx, targetId);
    return read.on && !read.on.has(shop) ? { published: [shop], unpublished: [] } : null;
  }
  read.on = await targetPublishedIds(ctx, targetId);
  if (!read.on) return null;
  const plan = channelPlan(read.names, pubs);
  const published = plan.publish.filter((id) => !read.on.has(id));
  const unpublished = plan.unpublish.filter((id) => read.on.has(id));
  return published.length || unpublished.length ? { published, unpublished } : null;
}

async function mirrorChannels(ctx, sourceId, targetId, label, publishedFallback) {
  const read = ctx._channelsRead?.targetId === targetId ? ctx._channelsRead : null;
  let names = read?.names || null;
  if (!read) {
    try {
      const d = await gql(ctx.source, Q_SOURCE_CHANNELS, { id: sourceId });
      const nodes = d?.node?.resourcePublications?.nodes;
      if (Array.isArray(nodes)) names = nodes.map((n) => n.publication?.name).filter(Boolean);
    } catch {
      /* source can't read publications */
    }
  }
  const pubs = names ? await targetPublications(ctx) : null;
  if (!names || !pubs?.length) {
    if (!publishedFallback) return 0;
    if (read && !read.on) {
      ctx.onLog(`  ⚠ Sales channels left as they are: ${label} — they couldn't be read, so they can't be backed up`);
      return 0;
    }
    if (read?.on.has(await getOnlineStorePublicationId(ctx))) return 0; // there already
    await publishToOnlineStore(ctx, targetId, label);
    return 0;
  }
  const plan = channelPlan(names, pubs);
  // channels the item is already on here (by publication id) are not
  // published again, nor ones it is already off unpublished; if that can't
  // be read, the whole plan is sent
  const on = read ? read.on : await targetPublishedIds(ctx, targetId);
  if (read && !on) {
    ctx.onLog(`  ⚠ Sales channels left as they are: ${label} — the ones it is on now couldn't be read, so they can't be backed up`);
    return 0;
  }
  if (on) {
    plan.publish = plan.publish.filter((id) => !on.has(id));
    plan.unpublish = plan.unpublish.filter((id) => on.has(id));
  }
  let sent = 0;
  for (const [mutation, key, ids] of [
    [M_PUBLISHABLE_PUBLISH, "publishablePublish", plan.publish],
    [M_PUBLISHABLE_UNPUBLISH, "publishableUnpublish", plan.unpublish],
  ]) {
    if (!ids.length) continue;
    try {
      const d = await gql(ctx.target, mutation, {
        id: targetId,
        input: ids.map((publicationId) => ({ publicationId })),
      });
      const errs = d?.[key]?.userErrors;
      if (errs?.length) ctx.onLog(`  ⚠ Sales channels not matched: ${label} — ${errText(errs)}`);
      else sent += ids.length;
    } catch (err) {
      ctx.onLog(`  ⚠ Sales channels not matched: ${label} — ${String(err.message).slice(0, 100)}`);
    }
  }
  return sent;
}

async function publishToOnlineStore(ctx, id, label) {
  const pubId = await getOnlineStorePublicationId(ctx);
  if (!pubId) return;
  try {
    const d = await gql(ctx.target, M_PUBLISHABLE_PUBLISH, {
      id,
      input: [{ publicationId: pubId }],
    });
    const errs = d?.publishablePublish?.userErrors;
    if (errs?.length) {
      ctx.onLog(`  ⚠ Not published: ${label} — ${errText(errs)}`);
    }
  } catch (err) {
    ctx.onLog(
      `  ⚠ Not published: ${label} — ${String(err.message).slice(0, 100)}`,
    );
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  PRODUCTS
// ═════════════════════════════════════════════════════════════════════════════
// Each variant / media item / metafield is read through the same selection in
// the list query and in the follow-up page queries below, so a product with
// more than one page of any of them is read completely (completeProduct).
const VARIANT_FIELDS = `
  sku title price compareAtPrice barcode taxable inventoryPolicy
  inventoryQuantity
  inventoryItem { tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode unitCost { amount } measurement { weight { value unit } } }
  selectedOptions { name value }
  media(first: 1) { edges { node { id ... on MediaImage { image { url } } } } }
  metafields(first: 50) { pageInfo { hasNextPage } edges { node { namespace key value type } } }`;
const MEDIA_FIELDS = `
  id mediaContentType alt
  ... on MediaImage { image { url } }
  ... on ExternalVideo { originUrl }
  ... on Video {
    filename
    originalSource { url fileSize mimeType format }
    sources { url fileSize mimeType format }
  }
  ... on Model3d {
    filename
    originalSource { url filesize mimeType format }
    sources { url filesize mimeType format }
  }`;
const METAFIELD_FIELDS = `namespace key value type`;

const Q_PRODUCTS = `#graphql
  query Products($cursor: String, $query: String) {
    products(first: 20, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title handle descriptionHtml vendor productType tags status templateSuffix
        isGiftCard requiresSellingPlan publishedAt
        category { id }
        seo { title description }
        options { name values }
        variants(first: 100) {
          pageInfo { hasNextPage endCursor }
          edges { node { ${VARIANT_FIELDS} } }
        }
        media(first: 50) {
          pageInfo { hasNextPage endCursor }
          edges { node { ${MEDIA_FIELDS} } }
        }
        metafields(first: 50) {
          pageInfo { hasNextPage endCursor }
          edges { node { ${METAFIELD_FIELDS} } }
        }
      } }
    }
  }`;

const Q_PRODUCT_MORE_VARIANTS = `#graphql
  query MoreVariants($id: ID!, $cursor: String) {
    product(id: $id) {
      variants(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${VARIANT_FIELDS} } }
      }
    }
  }`;
const Q_PRODUCT_MORE_MEDIA = `#graphql
  query MoreMedia($id: ID!, $cursor: String) {
    product(id: $id) {
      media(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${MEDIA_FIELDS} } }
      }
    }
  }`;
const Q_PRODUCT_MORE_METAFIELDS = `#graphql
  query MoreMetafields($id: ID!, $cursor: String) {
    product(id: $id) {
      metafields(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${METAFIELD_FIELDS} } }
      }
    }
  }`;
const MORE_QUERIES = {
  variants: Q_PRODUCT_MORE_VARIANTS,
  media: Q_PRODUCT_MORE_MEDIA,
  metafields: Q_PRODUCT_MORE_METAFIELDS,
};

// Read the rest of a product's variants, media and metafields.
async function readWholeProduct(ctx, p) {
  const extra = await completeProduct(p, async (field, id, cursor) => {
    const d = await gql(ctx.source, MORE_QUERIES[field], { id, cursor });
    await sleep(150);
    return d?.product?.[field];
  });
  const n = p.variants?.edges?.length || 0;
  if (extra.variants) ctx.onLog(`  … read all ${n} variants of ${p.title}`);
  if (n > MAX_VARIANTS) {
    ctx.onLog(`  ⚠ ${p.title} has ${n} variants; Shopify allows ${MAX_VARIANTS} — the rest can't be created.`);
  }
  const deep = (p.variants?.edges || []).filter((e) => e.node?.metafields?.pageInfo?.hasNextPage).length;
  if (deep) {
    ctx.onLog(`  ⚠ ${p.title}: ${deep} variant(s) have more than 50 metafields — only the first 50 of each were copied.`);
  }
}

const Q_TARGET_PRODUCT_BY_HANDLE = `#graphql
  query ByHandle($handle: String!) {
    productByHandle: productByIdentifier(identifier: { handle: $handle }) {
      id handle title status createdAt
      variants(first: 20) { nodes { sku } }
    }
  }`;

const Q_PRODUCT_BY_ID = `#graphql
  query ProductById($id: ID!) {
    product(id: $id) { id handle title status createdAt }
  }`;

const Q_TARGET_BY_SKU = `#graphql
  query BySku($q: String!, $cursor: String) {
    productVariants(first: 50, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { sku product { id handle title status } }
    }
  }`;

const Q_SOURCE_BY_SKU = `#graphql
  query SourceBySku($q: String!, $cursor: String) {
    productVariants(first: 50, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes { sku product { id handle title } }
    }
  }`;

// Every product carrying exactly this SKU. The search is tokenised ("AB-1"
// also returns "AB-10"), so it is paged; when even 20 pages don't end it, the
// answer isn't known and that is an error, never "not here".
async function productsBySku(admin, query, sku) {
  const found = new Map();
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const conn = (await gql(admin, query, { q: `sku:${qv(sku)}`, cursor }))?.productVariants;
    for (const p of productsWithSku(conn?.nodes, sku)) found.set(p.id, p);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) return [...found.values()];
  }
  throw new Error(`too many variants resemble SKU ${sku} to check it`);
}

const skusOf = (variants) =>
  (variants?.nodes || (variants?.edges || []).map((e) => e.node)).map((v) => String(v?.sku ?? "").trim()).filter(Boolean);

// The other source product this item here is noted as the copy of (ProductLink),
// while that one is still on the source; else null.
async function linkedElsewhere(ctx, targetId, p) {
  const from = await ctx.productLinks?.sourceOf(targetId);
  if (!from || from === p.id) return null;
  return (await gql(ctx.source, Q_PRODUCT_BY_ID, { id: from }))?.product || null;
}

// `hit` has p's handle on this store. Is it clearly the copy of another source
// product (whose handle p took over)? → that product, or null.
async function otherOwner(ctx, hit, p) {
  const noted = await linkedElsewhere(ctx, hit.id, p);
  if (noted) return noted;
  const here = skusOf(hit.variants);
  const own = new Set(skusOf(p.variants));
  if (!here.length || here.some((s) => own.has(s))) return null;
  let other = null;
  for (const sku of [...new Set(here)].slice(0, 3)) {
    const owners = await productsBySku(ctx.source, Q_SOURCE_BY_SKU, sku);
    if (owners.length !== 1 || owners[0].id === p.id || (other && other.id !== owners[0].id)) return null;
    other = owners[0];
  }
  if (sameTitle(hit, p) && !sameTitle(hit, other)) return null;
  // that product has its own copy here: this one isn't it
  const its = other.handle ? (await gql(ctx.target, Q_TARGET_PRODUCT_BY_HANDLE, { handle: other.handle }))?.productByHandle : null;
  return its && its.id !== hit.id ? null : other;
}
const sameTitle = (a, b) => {
  const t = (x) => String(x?.title ?? "").trim().toLowerCase();
  return t(a) !== "" && t(a) === t(b);
};

// Is a noted pair still right? Both stores may have changed since.
// → { use: product } | { unsure, later?, advice? } | {} (not the same any more)
async function checkPair(ctx, p, link, linked) {
  const handleSame = !!p.handle && linked.handle === p.handle;
  if (handleSame) return { use: linked };
  const own = skusOf(p.variants);
  const here = skusOf((await readTargetVariants(ctx, linked.id))?.variants);
  const sharesSku = (list) => list.some((s) => own.includes(s));
  const fits = (title, skus) => Number(title) + Number(sharesSku(skus));
  const linkedFits = fits(sameTitle(linked, p), here);
  const name = (x) => `"${x.title || x.handle}"`;
  if (!linkedFits) {
    // Another handle and title, and no SKU in common. A product that was only
    // found to match may be the merchant's own, put back since: matched as new
    // when its SKUs say so. A copy this app made was renamed on the source, or
    // reworked here; without SKUs to tell, it stays the copy.
    const skusDiffer = own.length > 0 && here.length > 0;
    if (!link.created && skusDiffer) return {};
    if (ctx.mode === "sync" && (!link.created || skusDiffer)) {
      return {
        unsure: `${name(linked)}, its copy on this store so far, now has another handle and title${skusDiffer ? " and other SKUs" : ""}`,
        advice: `If it is still the same product, give it the handle ${p.handle} here. If it isn't, disconnect the two stores and connect them again, so they are matched anew`,
      };
    }
  }
  if (ctx.mode !== "sync" || !p.handle) return { use: linked };
  // the source's handle is on another product here: the update would be refused
  const hit = (await gql(ctx.target, Q_TARGET_PRODUCT_BY_HANDLE, { handle: p.handle }))?.productByHandle;
  if (!hit || hit.id === linked.id) return { use: linked };
  const blocked = `its copy on this store is ${name(linked)}, but ${name(hit)} has the handle ${p.handle} here`;
  if (ctx._claimedProducts?.has(hit.id) || (await otherOwner(ctx, hit, p))) return { unsure: blocked, later: true };
  const hitFits = fits(sameTitle(hit, p), skusOf(hit.variants));
  if (hitFits && hitFits >= linkedFits) return { use: hit };
  return { unsure: blocked, advice: `Give ${name(hit)} another handle here, or delete the one you don't need` };
}

// This store's copy of a source product (lib/product-match.js), most certain
// first: the one the app noted as its copy (ProductLink), the one with the same
// handle (unless it is clearly another source product's copy), else one with
// its SKU whose handle changed and that is clearly the same.
// → { existing, unfinished? } | { unsure: reason, later?, advice? } | {}
// later: its handle is still on another product's copy, which a sync may
// rename further on in this run.
async function findTargetProduct(ctx, p) {
  const claimed = (ctx._claimedProducts ??= new Map());
  const links = ctx.productLinks;
  const taken = (hit) => ({ unsure: `"${hit.title || hit.handle}" on this store was already matched to ${claimed.get(hit.id)}` });
  // A sync notes the pair, so a later rename on either store can't mix it up.
  const use = async (hit) => {
    if (ctx.mode === "sync" && links) {
      const other = await links.otherStore(hit.id);
      if (other) {
        return {
          unsure: `"${hit.title || hit.handle}" on this store is the copy of a product of ${other}`,
          // the same product in both source stores, or two that only share a handle
          advice: sameTitle(hit, p) || skusOf(hit.variants).some((s) => skusOf(p.variants).includes(s))
            ? `It is already kept up to date from ${other}, so this version was not copied. To take it from here instead, disconnect ${other}`
            : `Give one of the two source products another handle and SKU, or disconnect ${other} if it shouldn't be copied from any more`,
        };
      }
      await links.save(p.id, hit.id, { unfinished: false, created: !!(await ctx.isCreatedItem?.(hit.id)) });
    }
    claimed.set(hit.id, p.title);
    return { existing: hit };
  };

  const link = (await links?.get(p.id)) || null;
  const linked = link && (await gql(ctx.target, Q_PRODUCT_BY_ID, { id: link.targetGid }))?.product;
  if (linked) {
    if (claimed.has(linked.id)) return taken(linked);
    const mine = await checkPair(ctx, p, link, linked);
    if (mine.use) return mine.use.id === linked.id ? keepPair() : use(mine.use);
    if (mine.unsure) return mine;
    if (!ctx.dryRun) await links.remove(p.id); // no longer the same product: matched as new
  }
  function keepPair() {
    claimed.set(linked.id, p.title);
    return { existing: linked, unfinished: !!link.unfinished };
  }

  let inTheWay = null; // a product here with p's handle that isn't p's copy
  if (p.handle) {
    const hit = (await gql(ctx.target, Q_TARGET_PRODUCT_BY_HANDLE, { handle: p.handle }))?.productByHandle;
    if (hit) {
      if (claimed.has(hit.id)) return taken(hit);
      const owner = await otherOwner(ctx, hit, p);
      if (!owner) return use(hit);
      inTheWay = {
        unsure: `"${hit.title || hit.handle}" on this store has the handle ${p.handle}, but it is the copy of "${owner.title || owner.handle || "another product"}" on the source store`,
        later: true,
      };
    }
  }
  const sku = skusOf(p.variants)[0];
  if (!sku) return inTheWay || {};
  const found = await productsBySku(ctx.target, Q_TARGET_BY_SKU, sku);
  // a product here whose handle and SKU another source product has is that
  // one's copy; with only its handle, just the same title can show it is p's
  const candidates = [];
  const handleElsewhere = new Set();
  for (const c of found) {
    if (candidates.length > 1) break; // already unclear
    const owner = c.handle ? (await gql(ctx.source, Q_TARGET_PRODUCT_BY_HANDLE, { handle: c.handle }))?.productByHandle : null;
    if (owner && owner.id !== p.id) {
      if (skusOf(owner.variants).includes(sku)) continue;
      handleElsewhere.add(c.id);
    }
    candidates.push(c);
  }
  if (!candidates.length) return inTheWay || {};
  const only = candidates.length === 1 ? candidates[0] : null;
  if (only && (await linkedElsewhere(ctx, only.id, p))) {
    return inTheWay || { unsure: `SKU ${sku} is on "${only.title || only.handle}" on this store, which is the copy of another product` };
  }
  const sourceCount = (await productsBySku(ctx.source, Q_SOURCE_BY_SKU, sku)).length;
  const ours = only && !handleElsewhere.has(only.id) && ctx.isCreatedItem ? await ctx.isCreatedItem(only.id) : false;
  const d = decideSkuMatch({ title: p.title, sku, candidates, sourceCount, copiedByUs: () => ours, claimed });
  if (d.product) return use(d.product);
  if (d.renamed && !handleElsewhere.has(only.id)) {
    const here = await readTargetVariants(ctx, only.id);
    const list = (v) => (v?.edges || []).map((e) => e.node);
    if (here && sameContents({ ...p, variants: list(p.variants) }, { ...here, variants: list(here.variants) }, found.length === 1 && sourceCount === 1)) {
      return use(only);
    }
  }
  return d;
}

const M_PRODUCT_CREATE = `#graphql
  mutation CreateProduct($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
    productCreate(product: $product, media: $media) {
      product {
        id handle
        variants(first: 1) { edges { node { id } } }
        media(first: 250) { nodes {
          id mediaContentType
          ... on MediaImage { image { url } }
          ... on ExternalVideo { originUrl }
          ... on Video { filename }
          ... on Model3d { filename }
        } }
      }
      userErrors { field message }
    }
  }`;

const M_PRODUCT_UPDATE = `#graphql
  mutation UpdateProduct($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product { id handle }
      userErrors { field message }
    }
  }`;

// existing target variants, so a sync can match them to source variants by SKU
const Q_TARGET_PRODUCT_VARIANTS = `#graphql
  query TargetVariants($id: ID!, $cursor: String) {
    product(id: $id) {
      id
      hasOnlyDefaultVariant
      vendor productType
      options { id name position values }
      variants(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node {
          id sku title price barcode
          selectedOptions { name value }
        } }
      }
    }
  }`;

// every variant of a target product, not just the first page
async function readTargetVariants(ctx, productId) {
  let cursor = null;
  let product = null;
  const edges = [];
  for (let page = 0; page < 20; page++) {
    const d = await gql(ctx.target, Q_TARGET_PRODUCT_VARIANTS, { id: productId, cursor });
    if (!d?.product) return product;
    if (!product) product = d.product;
    edges.push(...(d.product.variants?.edges || []));
    cursor = d.product.variants?.pageInfo?.hasNextPage ? d.product.variants.pageInfo.endCursor : null;
    if (!cursor) break;
  }
  return { ...product, variants: { edges } };
}

const M_PRODUCT_OPTIONS_CREATE = `#graphql
  mutation ProductOptionsCreate($productId: ID!, $options: [OptionCreateInput!]!, $variantStrategy: ProductOptionCreateVariantStrategy) {
    productOptionsCreate(productId: $productId, options: $options, variantStrategy: $variantStrategy) {
      product { id }
      userErrors { field message code }
    }
  }`;

// ProductUpdateInput is NOT a superset of ProductCreateInput: `giftCard` and
// `productOptions` are create-only, and sending them makes productUpdate fail
// input coercion. Keep only the fields the update input actually accepts.
const PRODUCT_UPDATE_FIELDS = [
  "category",
  "title",
  "handle",
  "descriptionHtml",
  "vendor",
  "productType",
  "tags",
  "status",
  "templateSuffix",
  "requiresSellingPlan",
  "seo",
  "metafields",
];

function productUpdateInput(product, id) {
  const out = { id };
  for (const k of PRODUCT_UPDATE_FIELDS) {
    if (product[k] !== undefined) out[k] = product[k];
  }
  return out;
}

const M_VARIANTS_BULK_CREATE = `#graphql
  mutation VariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
      productVariants { id }
      userErrors { field message }
    }
  }`;

const M_VARIANTS_BULK_UPDATE = `#graphql
  mutation VariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id }
      userErrors { field message }
    }
  }`;

// does the source product have real options (vs the implicit Title/Default)?
function hasRealOptions(p) {
  const opts = p.options || [];
  if (opts.length === 0) return false;
  if (opts.length === 1 && opts[0]?.name === "Title") return false;
  return true;
}

// map a source variant to a ProductVariantsBulkInput. `metafields` is passed in
// already remapped, because resolving references is async.
// `existing`: the variant is already on the target (a sync update), which is
// where "keep this store's prices" applies. Price rules are applied here, the
// one place every variant write goes through.
// null/undefined → leave as is; "" → clear; value → that one barcode.
export function barcodesInput(code) {
  if (code == null) return undefined;
  return code ? [{ value: String(code) }] : [];
}

function variantBulkInput(v, withOptionValues, metafields, ctx = null, existing = false) {
  const { fields, warnings } = priceFieldsFor(v, ctx?.priceRule, {
    existing,
    decimals: ctx?.priceDecimals ?? 2,
  });
  for (const w of warnings) ctx?.onLog?.(`  ⚠ ${v.sku || v.title || "variant"}: ${w}`);
  const input = {
    ...fields,
    // API 2026-10 dropped ProductVariantsBulkInput.barcode for a barcodes list.
    barcodes: barcodesInput(v.barcode),
  };
  const selling = variantSellingFields(v);
  Object.assign(input, selling.variant);
  const invItem = { ...selling.inventoryItem };
  if (v.sku) invItem.sku = v.sku;
  const w = v.inventoryItem?.measurement?.weight;
  if (w?.value != null)
    invItem.measurement = { weight: { value: w.value, unit: w.unit } };
  if (Object.keys(invItem).length) input.inventoryItem = invItem;
  if (withOptionValues) {
    input.optionValues = (v.selectedOptions || []).map((so) => ({
      optionName: so.name,
      name: so.value,
    }));
  }
  if (metafields?.length) input.metafields = metafields;
  return input;
}

// Identifies a variant across stores when it has no SKU: the sorted set of its
// option values ("Size=48"), falling back to the variant title.
function variantSignature(v) {
  const opts = (v.selectedOptions || [])
    .map((so) => `${so.name}=${so.value}`)
    .sort()
    .join("|");
  return opts || (v.title ? `title:${v.title}` : null);
}

// build variant inputs for a whole product, remapping each variant's metafields
async function variantInputsFor(ctx, sourceVariants, withOptionValues) {
  const out = [];
  for (const v of sourceVariants) {
    const mf = await metafieldsInput(ctx, v, { excludeSeo: true });
    out.push(variantBulkInput(v, withOptionValues, mf, ctx));
  }
  return out;
}

// Shopify lets a store that already has very many variants add only so many new
// ones a day. Once it says so, every further new product would fail too.
const DAILY_VARIANT_LIMIT = /daily variant creation limit|VARIANT_THROTTLE_EXCEEDED/i;

// productVariantsBulkCreate in batches: the first replaces the placeholder
// variant (REMOVE_STANDALONE_VARIANT), the rest add to it. → userErrors[]
const VARIANT_BATCH = 250;
async function bulkCreateVariants(ctx, productId, inputs, firstStrategy) {
  const errs = [];
  const batches = chunk(inputs.slice(0, MAX_VARIANTS), VARIANT_BATCH);
  for (let i = 0; i < batches.length; i++) {
    const strategy = i === 0 ? firstStrategy : "DEFAULT";
    errs.push(
      ...(await variantsWithoutBadMetafields(ctx, batches[i], async (variants) => {
        const d = await gql(ctx.target, M_VARIANTS_BULK_CREATE, { productId, variants, strategy });
        return d?.productVariantsBulkCreate?.userErrors || [];
      })),
    );
    if (batches.length > 1) await sleep(300);
  }
  return errs;
}

async function bulkUpdateVariants(ctx, productId, inputs) {
  const errs = [];
  for (const batch of chunk(inputs, VARIANT_BATCH)) {
    errs.push(
      ...(await variantsWithoutBadMetafields(ctx, batch, async (variants) => {
        const d = await gql(ctx.target, M_VARIANTS_BULK_UPDATE, { productId, variants });
        return d?.productVariantsBulkUpdate?.userErrors || [];
      })),
    );
  }
  return errs;
}

// A variant batch refused over its metafields (a value that doesn't fit this
// store's definition, ...) is sent again without the variant metafields, so
// prices, SKUs and options still land. → the userErrors of the last attempt
async function variantsWithoutBadMetafields(ctx, batch, send) {
  const errs = await send(batch);
  if (!errs.length || !mentionsMetafields(errs) || !batch.some((v) => v.metafields?.length)) return errs;
  ctx.onLog(`  ⚠ Variant metafields rejected — ${errText(errs)}; variants sent again without them`);
  return send(
    batch.map((v) => {
      const { metafields, ...rest } = v;
      void metafields;
      return rest;
    }),
  );
}

// Sync mode variant reconciliation. `productUpdate` cannot touch options or
// variants at all (`productOptions` is create-only), so an existing target
// product that was created without the source's options could never gain them —
// it just sat there with a single default variant. This brings the target's
// variant structure in line with the source:
//   1. add any option the source has and the target lacks;
//   2. if the target still only has the implicit default variant, rebuild the
//      variants from the source and drop that placeholder;
//   3. otherwise update matching variants (by options, else by a SKU only one
//      variant on each side has) and create the ones the target is missing.
// Variants that exist only on the target are left alone — a sync never deletes
// merchant data beyond the implicit default placeholder in step 2.
// → { sent, problem }: how many variants (and options) were sent to this store
// (a partly refused batch still counts: some of it may have been written), and
// what didn't work, or null. A product with a problem counts as failed.
// copy: "unfinished" when this is our copy whose variants may not be in yet:
// Shopify's $0.00 placeholder is then priced as the new variant it is;
// "finish" (Migrate) writes nothing but that placeholder and what is missing.
async function syncVariants(ctx, targetProductId, sourceProduct, copy = null) {
  const { target, onLog } = ctx;
  let sent = 0;
  let firstProblem = null;
  const result = () => ({ sent, problem: firstProblem });
  const sourceVariants = (sourceProduct.variants?.edges || []).map(
    (e) => e.node,
  );
  if (!sourceVariants.length) return result();

  const label = sourceProduct.title;
  const problem = (why) => {
    firstProblem ??= why;
    onLog(`  ⚠ ${label}: ${why}`);
  };
  const sourceRealOptions = hasRealOptions(sourceProduct);

  // metafields are async to build, so precompute one input per source variant
  const mfFor = new Map();
  for (const sv of sourceVariants) {
    mfFor.set(sv, await metafieldsInput(ctx, sv, { excludeSeo: true }));
  }

  try {
    let tp = await readTargetVariants(ctx, targetProductId);
    if (!tp) {
      problem("its variants couldn't be read on this store");
      return result();
    }

    // ── 1. create options the target is missing ──────────────────────────────
    if (sourceRealOptions) {
      const haveNames = new Set(
        (tp.options || [])
          .filter((o) => o.name !== "Title")
          .map((o) => o.name),
      );
      const missing = (sourceProduct.options || []).filter(
        (o) => !haveNames.has(o.name),
      );
      if (missing.length) {
        const odata = await gql(target, M_PRODUCT_OPTIONS_CREATE, {
          productId: targetProductId,
          options: missing.map((o, i) => ({
            name: o.name,
            position: haveNames.size + i + 1,
            values: (o.values || []).map((v) => ({ name: v })),
          })),
          variantStrategy: "LEAVE_AS_IS",
        });
        const oerrs = odata?.productOptionsCreate?.userErrors;
        sent += missing.length;
        if (oerrs?.length) {
          problem(`options not added — ${errText(oerrs)}`);
        } else {
          onLog(
            `  + ${missing.length} option(s) added to ${label}: ${missing.map((o) => o.name).join(", ")}`,
          );
          tp = (await readTargetVariants(ctx, targetProductId)) || tp;
        }
      }
    }

    const targetVariants = (tp.variants?.edges || []).map((e) => e.node);

    // ── 2. target has only the implicit default variant → rebuild from source ─
    if (sourceRealOptions && tp.hasOnlyDefaultVariant) {
      const verrs = await bulkCreateVariants(
        ctx,
        targetProductId,
        sourceVariants.map((sv) => variantBulkInput(sv, true, mfFor.get(sv), ctx)),
        "REMOVE_STANDALONE_VARIANT",
      );
      sent += sourceVariants.length;
      if (verrs?.length) {
        problem(`variants not all created — ${errText(verrs)}`);
      } else {
        onLog(`  + ${sourceVariants.length} variant(s) created for ${label}`);
      }
      await sleep(200);
      return result();
    }

    // ── 3. match, update, and create what's missing ───────────────────────────
    // with one variant on each side and no real options, they correspond
    const singleton =
      !sourceRealOptions &&
      targetVariants.length === 1 &&
      sourceVariants.length === 1;

    const match = singleton
      ? { updates: [{ source: sourceVariants[0], target: targetVariants[0] }], creates: [], unsure: [] }
      : matchVariants(sourceVariants, targetVariants, variantSignature);
    const updates = match.updates
      .filter(({ target: tv }) => copy !== "finish" || isPlaceholder(tv))
      .map(({ source: sv, target: tv }) => ({
        id: tv.id,
        ...variantBulkInput(sv, false, mfFor.get(sv), ctx, !(copy && isPlaceholder(tv))),
      }));
    // only meaningful with real options — otherwise there's nothing to
    // distinguish a second variant by
    const creates = sourceRealOptions ? match.creates.map((sv) => variantBulkInput(sv, true, mfFor.get(sv), ctx)) : [];
    if (match.unsure.length) {
      problem(`${match.unsure.length} variant(s) not synced: SKU ${match.unsure[0].sku} is on several variants whose options don't match (nothing was changed on them)`);
    }

    if (updates.length) {
      const verrs = await bulkUpdateVariants(ctx, targetProductId, updates);
      sent += updates.length;
      if (verrs?.length) {
        problem(`variants not all updated — ${errText(verrs)}`);
      } else {
        onLog(`  ↻ ${updates.length} variant(s) synced`);
      }
    }

    if (creates.length) {
      const cerrs = await bulkCreateVariants(ctx, targetProductId, creates, "DEFAULT");
      sent += creates.length;
      if (cerrs?.length) {
        problem(`new variants not all added — ${errText(cerrs)}`);
      } else {
        onLog(`  + ${creates.length} new variant(s) added to ${label}`);
      }
    }
  } catch (err) {
    problem(`variants not synced — ${String(err.message).slice(0, 120)}`);
  }
  await sleep(200);
  return result();
}

// Media past the first batch go through productUpdate(media:) in batches.
const M_PRODUCT_ADD_MEDIA = `#graphql
  mutation AddMedia($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
    productUpdate(product: $product, media: $media) {
      product {
        id
        media(first: 250) { nodes {
          id mediaContentType
          ... on MediaImage { image { url } }
          ... on ExternalVideo { originUrl }
          ... on Video { filename }
          ... on Model3d { filename }
        } }
      }
      userErrors { field message }
    }
  }`;
const MEDIA_BATCH = 50;

// One productUpdate(media:) call. before: Set of the product's media ids,
// kept up to date. → { errs, added: [{ sourceId, targetId }] } — only media
// this call created (new in its own response), paired with the source media
// they copy (lib/media-plan.js pairAddedMedia).
async function addProductMedia(ctx, productId, inputs, sources, before) {
  const md = await gql(ctx.target, M_PRODUCT_ADD_MEDIA, { product: { id: productId }, media: inputs });
  const errs = md?.productUpdate?.userErrors;
  const nodes = md?.productUpdate?.product?.media?.nodes || [];
  const fresh = before ? nodes.filter((n) => n?.id && !before.has(n.id)) : [];
  if (before) for (const n of nodes) if (n?.id) before.add(n.id);
  // media nodes new in the response are paired and recorded even when some
  // inputs were refused (userErrors), so nothing this call made is forgotten
  return { errs, added: pairAddedMedia(sources, fresh) };
}

// Shopify-hosted videos and 3D models: downloaded from the source and uploaded
// to this store (app/media-transfer.server.js), then added to the product.
// One that can't be copied is skipped with the reason; the product stays.
// A file that failed twice for this store pairing is left alone for a day
// (lib/media-failures.js), so a sync doesn't download it again every run.
// opts.before (Set of the product's media ids) makes it report what it added:
// → [{ sourceId, targetId }]
async function uploadProductMedia(ctx, productId, title, uploads, { before = null } = {}) {
  let added = 0;
  const pairs = [];
  for (const m of uploads || []) {
    const kind = m.mediaContentType === "MODEL_3D" ? "3D model" : "video";
    const src = pickUploadSource(m);
    const name = m.filename || kind;
    if (src.skip) {
      ctx.onLog(`  ⚠ ${title}: ${kind} ${name} not copied — ${src.skip}. Upload it again on this store's product page.`);
      continue;
    }
    const failKey = mediaFailureKey(ctx.pairingKey, m.id);
    if (mediaFailures.blocked(failKey)) {
      ctx.onLog(`  ⚠ ${title}: ${kind} ${name} not copied — it failed twice already, so it isn't tried again today. Upload it on this store's product page.`);
      continue;
    }
    if (mediaTimeouts.blocked(failKey)) {
      ctx.onLog(`  ⚠ ${title}: ${kind} ${name} not copied — it timed out ${TIMEOUTS_BEFORE_FAILURE} times, so it isn't tried again today. Upload it on this store's product page.`);
      continue;
    }
    const up = await rehostMedia(gql, ctx.target, src);
    if (up.error) {
      // our own disk space says nothing about the file: tried again next time
      // without counting. A timeout may be the file (one that never
      // finishes), so those are counted apart and stop it after 3.
      let retry = up.transient;
      if (up.transient && isTimeoutTransferError(up.error)) {
        mediaTimeouts.fail(failKey);
        retry = !mediaTimeouts.blocked(failKey);
      } else if (!up.transient) {
        mediaFailures.fail(failKey);
      }
      ctx.onLog(`  ⚠ ${title}: ${kind} ${name} not copied — ${up.error}.${retry ? " It is tried again on the next run." : " Upload it again on this store's product page."}`);
      continue;
    }
    try {
      const { errs, added: got } = await addProductMedia(
        ctx,
        productId,
        [{ originalSource: up.resourceUrl, alt: m.alt || "", mediaContentType: src.resource }],
        [m],
        before,
      );
      pairs.push(...got);
      if (errs?.length) {
        mediaFailures.fail(failKey);
        ctx.onLog(`  ⚠ ${title}: ${kind} ${name} not added — ${errText(errs)}`);
      } else {
        mediaFailures.clear(failKey);
        mediaTimeouts.clear(failKey);
        added++;
      }
    } catch (err) {
      mediaFailures.fail(failKey);
      ctx.onLog(`  ⚠ ${title}: ${kind} ${name} not added — ${String(err.message).slice(0, 100)}`);
    }
    await sleep(250);
  }
  if (added) ctx.onLog(`  + ${added} video/3D file${added === 1 ? "" : "s"} uploaded to ${title} (Shopify finishes processing them in the background)`);
  return pairs;
}

// A product holds at most 250 media, so one page is all of them.
const Q_TARGET_PRODUCT_MEDIA = `#graphql
  query TargetProductMedia($id: ID!) {
    product(id: $id) {
      media(first: 250) { edges { node {
        id status mediaContentType
        ... on MediaImage { image { url } }
        ... on ExternalVideo { originUrl }
        ... on Video { filename }
        ... on Model3d { filename }
      } } }
    }
  }`;

// Variants can number up to 2,048, so they are paged.
const Q_TARGET_PRODUCT_VARIANT_MEDIA = `#graphql
  query TargetProductVariantMedia($id: ID!, $cursor: String) {
    product(id: $id) {
      variants(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node {
          id sku title
          selectedOptions { name value }
          media(first: 1) { edges { node { id } } }
        } }
      }
    }
  }`;

async function targetVariantsWithMedia(ctx, productId) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const d = await gql(ctx.target, Q_TARGET_PRODUCT_VARIANT_MEDIA, { id: productId, cursor });
    const conn = d?.product?.variants;
    for (const e of conn?.edges || []) out.push({ ...e.node, hasMedia: !!e.node.media?.edges?.length });
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) break;
  }
  return out;
}

const M_VARIANT_APPEND_MEDIA = `#graphql
  mutation VariantAppendMedia($productId: ID!, $variantMedia: [ProductVariantAppendMediaInput!]!) {
    productVariantAppendMedia(productId: $productId, variantMedia: $variantMedia) {
      userErrors { field message }
    }
  }`;

// Each variant shows the same image as on the source store
// (lib/media-plan.js variantMediaLinks). Each source image is found through
// its known copy first (pairs: this run's productCreate/productUpdate
// pairings; else the MediaLink rows of earlier runs), then by file name.
// Shopify only attaches media that has finished processing, so a fresh copy
// is waited for briefly. A variant image that can't be linked is logged.
// "variant image could not be linked" is said once a day per product and
// store pairing (a variant that never matches would repeat on every sync)
const variantImageWarning = makeWarnOnce(24 * 60 * 60 * 1000);

// → how many variant images it linked
async function linkVariantMedia(ctx, productId, sourceProduct, pairs = null) {
  const sourceVariants = (sourceProduct.variants?.edges || []).map((e) => {
    const img = e.node.media?.edges?.[0]?.node;
    return { ...e.node, imageKey: mediaName(img), imageId: img?.id || null };
  });
  if (!sourceVariants.some((v) => v.imageKey || v.imageId)) return 0;
  try {
    const links = new Map();
    const imageIds = [...new Set(sourceVariants.map((v) => v.imageId).filter(Boolean))];
    if (ctx.mediaLinks && imageIds.length) {
      try {
        const saved = await ctx.mediaLinks.load(imageIds);
        for (const [k, v] of saved || []) links.set(k, v);
      } catch {
        /* not readable: matched by file name only */
      }
    }
    for (const pr of pairs || []) if (pr?.sourceId && pr?.targetId) links.set(pr.sourceId, pr.targetId);
    let res = { plan: [], unlinked: [] };
    let notReady = 0;
    const targetVariants = await targetVariantsWithMedia(ctx, productId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const d = await gql(ctx.target, Q_TARGET_PRODUCT_MEDIA, { id: productId });
      const media = (d?.product?.media?.edges || []).map((e) => e.node);
      const ready = media.filter((m) => m.status === "READY").map((m) => ({ id: m.id, key: mediaName(m) }));
      // media that failed processing will never be ready: don't wait for it
      const all = media.filter((m) => m.status !== "FAILED").map((m) => ({ id: m.id, key: mediaName(m) }));
      const wanted = variantMediaLinks(sourceVariants, targetVariants, all, links);
      res = variantMediaLinks(sourceVariants, targetVariants, ready, links);
      notReady = Math.max(0, wanted.plan.length - res.plan.length);
      if (res.plan.length >= wanted.plan.length) break;
      await sleep(2000);
    }
    if (res.unlinked.length && variantImageWarning(`${ctx.pairingKey || ""}|${productId}`)) {
      const missing = res.unlinked.filter((u) => u.reason === "no-image");
      const noVariant = res.unlinked.filter((u) => u.reason === "no-variant");
      const names = (list) => list.slice(0, 5).map((u) => u.label).join(", ") + (list.length > 5 ? ` +${list.length - 5} more` : "");
      const why = [];
      if (missing.length) {
        why.push(
          notReady
            ? `${missing.length} still being processed by Shopify or not found on this product (${names(missing)}) — checked again on the next sync`
            : `no matching image on this product for ${missing.length} (${names(missing)})`,
        );
      }
      if (noVariant.length) why.push(`no matching variant for ${noVariant.length} (${names(noVariant)})`);
      ctx.onLog(`  ⚠ ${sourceProduct.title}: variant image could not be linked: ${why.join("; ")}`);
    }
    const plan = res.plan;
    if (!plan.length) return 0;
    const r = await gql(ctx.target, M_VARIANT_APPEND_MEDIA, { productId, variantMedia: plan });
    const errs = r?.productVariantAppendMedia?.userErrors;
    if (errs?.length) {
      ctx.onLog(`  ⚠ ${sourceProduct.title}: variant images not linked — ${errText(errs)}`);
      return 0;
    }
    ctx.onLog(`  + ${plan.length} variant image${plan.length === 1 ? "" : "s"} linked`);
    return plan.length;
  } catch (err) {
    ctx.onLog(`  ⚠ ${sourceProduct.title}: variant images not linked — ${String(err.message).slice(0, 100)}`);
    return 0;
  }
}

// Sync of an existing product: add the source media this product lacks
// (compared by file name), never removing or reordering what is there
// (lib/media-plan.js mediaToAdd: waits while media are processing; a source
// media an earlier sync already added is not added again). Only the media
// these calls created are recorded, so Undo removes those and nothing the
// merchant added meanwhile; which source media each one copies is remembered
// for the next sync.
// → how many media it added
async function addMissingMedia(ctx, productId, p) {
  try {
    const d = await gql(ctx.target, Q_TARGET_PRODUCT_MEDIA, { id: productId });
    const have = (d?.product?.media?.edges || []).map((e) => e.node);
    const sourceMedia = (p.media?.edges || []).map((e) => e.node);
    let links = null;
    if (ctx.mediaLinks && sourceMedia.length) {
      try {
        links = await ctx.mediaLinks.load(sourceMedia.map((m) => m.id).filter(Boolean));
      } catch {
        /* not readable: compared by file name only */
      }
    }
    const plan = mediaToAdd(sourceMedia, have, links);
    if (plan.wait) {
      ctx.onLog(`  ↪︎ ${p.title}: ${plan.wait} media still processing on this store — missing media are checked on the next sync`);
      return 0;
    }
    const missing = plan.add;
    if (!missing.length) return 0;
    if (ctx.dryRun) {
      ctx.onLog(`  • Would add ${missing.length} missing media to ${p.title}`);
      return 0;
    }
    const before = new Set(have.map((m) => m.id));
    const copies = [];
    const uploads = [];
    for (const m of missing) {
      const one = mediaInputs({ media: { edges: [{ node: m }] } });
      if (one.copy[0]) copies.push({ source: m, input: one.copy[0] });
      else if (one.upload[0]) uploads.push(m);
    }
    const pairs = [];
    let copied = 0;
    for (const batch of chunk(copies, MEDIA_BATCH)) {
      const { errs, added } = await addProductMedia(
        ctx,
        productId,
        batch.map((c) => c.input),
        batch.map((c) => c.source),
        before,
      );
      if (errs?.length) ctx.onLog(`  ⚠ Some images not added to ${p.title} — ${errText(errs)}`);
      else copied += batch.length;
      pairs.push(...added);
      await sleep(250);
    }
    if (copied) ctx.onLog(`  + ${copied} missing image${copied === 1 ? "" : "s"}/video link${copied === 1 ? "" : "s"} added to ${p.title}`);
    pairs.push(...(await uploadProductMedia(ctx, productId, p.title, uploads, { before })));
    for (const pr of pairs) ctx.record(pr.targetId); // Undo: fileDelete
    const known = pairs.filter((pr) => pr.sourceId);
    if (ctx.mediaLinks && known.length) {
      await ctx.mediaLinks.save(known).catch(() => {});
    }
    return pairs.length;
  } catch (err) {
    ctx.onLog(`  ⚠ ${p.title}: media not checked — ${String(err.message).slice(0, 100)}`);
    return 0;
  }
}

// Short "price 10.00 → 11.99" for dry-run lines, when a price rule is on.
function pricePreview(ctx, p, existing) {
  if (!ruleIsActive(ctx.priceRule)) return "";
  const v = p.variants?.edges?.[0]?.node;
  if (!v) return "";
  const { fields } = priceFieldsFor(v, ctx.priceRule, { existing, decimals: ctx.priceDecimals });
  if (fields.price === undefined) return " — this store's prices kept";
  const more = (p.variants?.edges?.length || 1) - 1;
  return ` — price ${v.price} → ${fields.price}${more > 0 ? ` (+${more} more variant${more === 1 ? "" : "s"})` : ""}`;
}

// Statuses a shopper can't buy from. A product goes from one of these to a
// live one only after its variants are right (an empty copy has a $0.00 one).
const OFF_SALE = new Set(["DRAFT", "ARCHIVED"]);

// → what went wrong, or null. Setting a status twice is harmless, so a call
// that got no answer is simply sent again.
async function setProductStatus(ctx, id, status) {
  for (let attempt = 1; ; attempt++) {
    try {
      const d = await gql(ctx.target, M_PRODUCT_UPDATE, { product: { id, status } });
      const errs = d?.productUpdate?.userErrors;
      return errs?.length ? errText(errs) : null;
    } catch (err) {
      if (attempt >= 3) return String(err.message).slice(0, 100);
      await sleep(2000 * attempt);
    }
  }
}

// productCreate's own variant: no SKU and $0.00
const isPlaceholder = (v) => !String(v?.sku ?? "").trim() && v?.price != null && Number(v.price) === 0;

// Copies made before unfinished ones were noted: a draft of ours that is
// nothing but the placeholder. Only used by a sync that keeps this store's
// prices, to know that this $0.00 is no price of the merchant's.
async function looksUnfinished(ctx, existing) {
  if (existing.status !== "DRAFT" || !(await ctx.isCreatedItem?.(existing.id))) return false;
  const vs = (await readTargetVariants(ctx, existing.id))?.variants?.edges || [];
  return vs.length === 1 && isPlaceholder(vs[0].node);
}

// Why this product must not go live yet: a variant costs 0.00 here and not on
// the source. null when it may.
async function freeByMistake(ctx, targetId, p) {
  let here;
  try {
    here = ((await readTargetVariants(ctx, targetId))?.variants?.edges || []).map((e) => e.node);
  } catch (err) {
    return `its prices couldn't be checked (${String(err.message).slice(0, 80)})`;
  }
  const zero = here.filter((v) => v.price != null && Number(v.price) === 0);
  if (!zero.length) return null;
  const from = (p.variants?.edges || []).map((e) => e.node);
  const pairs = hasRealOptions(p) || here.length > 1
    ? matchVariants(from, here, variantSignature).updates
    : [{ source: from[0], target: here[0] }];
  const free = new Set(pairs.filter((x) => Number(x.source?.price) === 0).map((x) => x.target.id));
  const bad = zero.filter((v) => !free.has(v.id));
  if (!bad.length) return null;
  const kept = ctx.priceRule?.keepTargetPrices ? "; your price rule keeps this store's prices, so set the price here" : "";
  return `${bad.length} variant(s) cost 0.00 here but not on the source${kept}`;
}

// A copy an earlier run began and was stopped on (ProductLink.unfinished).
// Migrate completes it: what is missing, never what the merchant may have
// changed since. A draft the merchant has worked on stays a draft.
// → { wrong: what is still wrong, or null, kept: true when it stays a draft }
async function finishCopy(ctx, existing, p, status) {
  const reworked = await changedHere(ctx, existing, p);
  const wrong = await finishSteps(ctx, existing, p, reworked ? existing.status : status);
  return { wrong, kept: reworked && status !== existing.status };
}

// Has somebody changed this unfinished copy since the run that began it? Its
// title, its handle, or a variant that isn't the one that run would have made.
async function changedHere(ctx, existing, p) {
  if (!sameTitle(existing, p) || (p.handle && existing.handle !== p.handle)) return true;
  const here = ((await readTargetVariants(ctx, existing.id))?.variants?.edges || []).map((e) => e.node).filter((v) => !isPlaceholder(v));
  const from = (p.variants?.edges || []).map((e) => e.node);
  const bySig = new Map(from.map((v) => [variantSignature(v), v]));
  return here.some((v) => {
    const sv = hasRealOptions(p) ? bySig.get(variantSignature(v)) : from[0];
    if (!sv || String(sv.sku ?? "").trim() !== String(v.sku ?? "").trim()) return true;
    const { price } = priceFieldsFor(sv, ctx.priceRule, { existing: false, decimals: ctx.priceDecimals }).fields;
    return price != null && v.price != null && Number(price) !== Number(v.price);
  });
}

async function finishSteps(ctx, existing, p, status) {
  const { problem } = await syncVariants(ctx, existing.id, p, "finish");
  await addMissingMedia(ctx, existing.id, p);
  await linkVariantMedia(ctx, existing.id, p);
  if (problem) return problem;
  await mirrorChannels(ctx, p.id, existing.id, p.title, !!p.publishedAt);
  if (status === existing.status) return null;
  if (!OFF_SALE.has(status)) {
    const free = await freeByMistake(ctx, existing.id, p);
    if (free) return free;
  }
  const refused = await setProductStatus(ctx, existing.id, status);
  return refused ? `it couldn't be set to ${status} (${refused})` : null;
}

async function migrateProducts(ctx) {
  const { source, target, onLog, counters, consume, hasQuota } = ctx;

  const failedBefore = counters.failed;
  let limited = false;
  let variantLimit = null; // { left }: new products not tried once Shopify said no more today
  let read = 0;

  // products whose handle another copy here still has get a second try once the
  // run has been through the others (a sync renames that copy)
  const later = new Map();
  const isHere = async (p) =>
    !!(await ctx.productLinks?.get(p.id)) || !!(await gql(target, Q_TARGET_PRODUCT_BY_HANDLE, { handle: p.handle }))?.productByHandle;
  const queue = (async function* () {
    for await (const page of pages(source, Q_PRODUCTS, "products", { query: ctx.productQuery })) {
      read += page.length;
      onLog(`Read ${read} products from the source store…`);
      for (const some of chunk(page, AHEAD)) {
        if (!variantLimit) await ctx.prepareTexts(some, (p) => p.descriptionHtml, isHere);
        yield* some;
      }
    }
    for (const [p] of later) yield p;
  })();

  for await (const p of queue) {
    if (ctx.stopOnQuota()) {
      limited = true;
      onLog("Quota reached — stopping product import.");
      break;
    }
    if (!(await ctx.next(p.id, p.title))) continue;

    try {
      if (!later.has(p)) {
        await readWholeProduct(ctx, p);
      }
    } catch (err) {
      // Never copy half a product silently: say so and move on.
      counters.failed++;
      onLog(`✕ Couldn't read all of ${p.title} from the source — ${String(err.message).slice(0, 120)}`);
      continue;
    }

    // duplicate detection: by handle, then by SKU when that is clear
    // A failed lookup fails this product only — thrown, it ended the whole
    // products step and left every later product unprocessed and uncounted.
    let existing = null;
    let unfinished = false;
    let productMf;
    try {
      const match = await findTargetProduct(ctx, p);
      if (match.unsure && match.later && ctx.mode === "sync" && !later.has(p) && later.size < 100) {
        later.set(p, true);
        ctx.postpone();
        continue;
      }
      if (match.unsure) {
        counters.failed++;
        const advice = match.advice || (match.later
          ? "Give that product another handle here"
          : "If it is the same product (renamed or translated), give it the same handle here or the same barcode on both stores; if not, give them different SKUs");
        onLog(`✕ Not copied: ${p.title} — ${match.unsure}. Nothing was changed. ${advice}.`);
        continue;
      }
      existing = match.existing || null;
      unfinished = !!existing && !!match.unfinished;
      // Being created when the server restarted, the answer never came: nothing
      // here had this handle then, so a draft that has it now is this run's.
      if (existing && !unfinished && ctx.mode === "migrate" && ctx.madeByRun(existing) && !ctx._createdSet.has(existing.id) && existing.status === "DRAFT" && existing.title === p.title) {
        ctx.record(existing.id);
        await ctx.saveCreated();
        await ctx.productLinks?.save(p.id, existing.id, { unfinished: true, created: true });
        unfinished = true;
      }
      if (existing && !unfinished && ctx.mode === "sync" && ctx.priceRule?.keepTargetPrices) {
        unfinished = await looksUnfinished(ctx, existing);
      }
      productMf = await metafieldsInput(ctx, p, { excludeSeo: true });
    } catch (err) {
      counters.failed++;
      onLog(`✕ Couldn't check ${p.title} on this store — ${String(err.message).slice(0, 120)}`);
      continue;
    }

    if (existing ? ctx.mode === "sync" : !variantLimit) p.descriptionHtml = await ctx.moveTextImages(p.descriptionHtml, existing);

    const realOptions = hasRealOptions(p);
    const product = {
      title: p.title,
      handle: p.handle,
      descriptionHtml: p.descriptionHtml,
      vendor: p.vendor,
      productType: p.productType,
      // Shopify's product taxonomy is shared by every store, so the id carries over
      category: p.category?.id || undefined,
      tags: p.tags,
      status: p.status || "ACTIVE",
      templateSuffix: p.templateSuffix || null,
      giftCard: !!p.isGiftCard,
      requiresSellingPlan: !!p.requiresSellingPlan,
      seo:
        p.seo && (p.seo.title || p.seo.description)
          ? {
              title: p.seo.title || undefined,
              description: p.seo.description || undefined,
            }
          : undefined,
      metafields: productMf,
    };
    if (realOptions) {
      product.productOptions = (p.options || []).map((o) => ({
        name: o.name,
        values: (o.values || []).map((v) => ({ name: v })),
      }));
    }

    const { copy: media, copySources: mediaSources, upload } = mediaInputs(p);

    // EXISTING item: sync mode updates it (overwrite), migrate mode skips it.
    if (existing) {
      if (ctx.mode !== "sync") {
        // no draft any more: the status is the very last thing this app sets,
        // so either the copy was done or the merchant has decided about it
        if (ctx.dryRun || !unfinished || existing.status !== "DRAFT") {
          if (unfinished && !ctx.dryRun) await ctx.productLinks.save(p.id, existing.id, { unfinished: false });
          if (ctx.inDoubt() && ctx._createdSet.has(existing.id)) {
            ctx.countAsCreated(p.title); // the restart came right after its last write
            continue;
          }
          counters.skipped++;
          onLog(`↪︎ Skipped (exists): ${p.title}${ctx.dryRun ? pricePreview(ctx, p, true) : ""}`);
          continue;
        }
        onLog(`  … finishing ${p.title}, which an earlier run was stopped on`);
        const { wrong, kept } = await finishCopy(ctx, existing, p, product.status).catch((err) => ({ wrong: String(err.message).slice(0, 120) }));
        if (wrong) {
          counters.failed++;
          onLog(`✕ Not finished: ${p.title} — ${wrong}. It stays off sale; run this again to finish it.`);
        } else {
          await ctx.productLinks.save(p.id, existing.id, { unfinished: false });
          // made by this very run, before a restart: not billed yet
          if (ctx.inDoubt() && ctx._createdSet.has(existing.id)) {
            counters.created++;
            consume();
          } else counters.updated++;
          onLog(`↻ Finished: ${p.title}${kept ? " — it was changed on one of the stores meanwhile, so it stays a draft; publish it when it is ready" : ""}`);
        }
        await sleep(200);
        continue;
      }
      const input = productUpdateInput(product, existing.id);
      // Keep what this store has before overwriting it (paid plans): taken
      // only when the product or its variants would change (productWouldChange).
      if (ctx.backup) {
        const kept = await ctx.backup.product(
          existing.id,
          p.title,
          input,
          (p.variants?.edges || []).map((e) => ({
            ...priceFieldsFor(e.node, ctx.priceRule, { existing: !unfinished, decimals: ctx.priceDecimals }).fields,
            sku: e.node.sku,
            barcode: e.node.barcode,
            ...backupSellingFields(e.node),
          })),
        );
        if (!kept || !(await ctx.backup.placement(existing.id, p.title, { channels: await plannedChannelChanges(ctx, p.id, existing.id, !!p.publishedAt) }))) {
          await sleep(200);
          continue; // no backup, no overwrite (logged and counted)
        }
      }
      // product fields the same here already: not sent; the product is
      // counted below, once its variants, media and channels are done
      const detailsUnchanged = await syncUnchanged(ctx, "product", existing.id, input);
      // off sale here, live on the source: goes live after its variants
      const goLive = OFF_SALE.has(existing.status) && !OFF_SALE.has(product.status);
      if (goLive) delete input.status;
      let channelChanges = 0;
      let detailsFailed = false; // already logged and counted
      if (detailsUnchanged) {
        channelChanges = await mirrorChannels(ctx, p.id, existing.id, p.title, !!p.publishedAt);
      } else {
        try {
          // A single bad metafield (type mismatch with an existing target
          // definition, reserved key, …) rejects the whole mutation. Rather than
          // lose the product's core fields too, retry without the bad ones.
          const { errs: uerrs } = await sendDroppingBadMetafields(ctx, p.title, input, async (product) => {
            const data = await gql(target, M_PRODUCT_UPDATE, { product });
            return { data, errs: data?.productUpdate?.userErrors };
          });

          if (uerrs?.length) {
            detailsFailed = true;
            counters.failed++;
            onLog(`✕ Update failed: ${p.title} — ${errText(uerrs)}`);
          } else if (!goLive) {
            await mirrorChannels(ctx, p.id, existing.id, p.title, !!p.publishedAt);
          }
        } catch (err) {
          detailsFailed = true;
          counters.failed++;
          onLog(
            `✕ Update error: ${p.title} — ${String(err.message).slice(0, 160)}`,
          );
        }
      }

      // A refused product update means this may not be what we think it is, or
      // can't be written now: its variants and images are left alone too. (A bad
      // metafield doesn't get here: it is left out above.)
      if (detailsFailed) {
        await sleep(200);
        continue;
      }
      const variants = await syncVariants(ctx, existing.id, p, unfinished ? "unfinished" : null);
      const variantsSent = variants.sent;
      let variantProblem = variants.problem;
      // media the source has and this product lacks, then variant images
      const mediaAdded = await addMissingMedia(ctx, existing.id, p);
      const imagesLinked = await linkVariantMedia(ctx, existing.id, p);
      if (goLive) {
        variantProblem ||= await freeByMistake(ctx, existing.id, p);
        if (!variantProblem) {
          const notLive = await setProductStatus(ctx, existing.id, product.status);
          if (notLive) variantProblem = `it couldn't be set to ${product.status} (${notLive})`;
          else await mirrorChannels(ctx, p.id, existing.id, p.title, !!p.publishedAt);
        } else {
          onLog(`  ⚠ ${p.title} stays off sale until its variants are right`);
        }
      }
      if (unfinished && !variantProblem) {
        await ctx.productLinks?.save(p.id, existing.id, { unfinished: false });
      }
      if (variantProblem) {
        // prices or stock settings didn't land: never reported as updated
        counters.failed++;
        onLog(`✕ Not fully synced: ${p.title} — ${variantProblem}`);
      } else if (!detailsUnchanged) {
        counters.updated++;
        onLog(`↻ Updated: ${p.title}`);
      } else {
        // unchanged only when nothing at all was sent for it
        if (variantsSent || mediaAdded || imagesLinked || channelChanges) {
          counters.updated++;
          onLog(`↻ Updated: ${p.title} — product details unchanged; ${[
            variantsSent && `${variantsSent} variant(s) synced`,
            mediaAdded && `${mediaAdded} media added`,
            imagesLinked && `${imagesLinked} variant image(s) linked`,
            channelChanges && "sales channels matched",
          ].filter(Boolean).join(", ")}`);
        } else {
          counters.skipped++;
          onLog(`↪︎ Skipped (unchanged): ${p.title}`);
        }
      }
      await sleep(200);
      continue;
    }

    if (!ctx.canCreate()) {
      ctx.notCreated(`${p.title}${ctx.dryRun ? pricePreview(ctx, p, false) : ""}`);
      // dry run: later steps (discounts) treat it as here
      ctx.planned?.("product", p.handle);
      for (const e of p.variants?.edges || []) ctx.planned?.("sku", e.node?.sku?.trim());
      continue;
    }

    if (variantLimit) {
      variantLimit.left++;
      counters.failed++;
      continue;
    }

    // Created as a draft and made live at the end: productCreate leaves a
    // $0.00 placeholder variant, which must never be on sale, not even when
    // this server stops before the real variants are in.
    let createdId = null;
    try {
      const firstMedia = media.slice(0, MEDIA_BATCH);
      // same degradation as the update path: keep the product, drop the
      // metafields Shopify wouldn't accept
      const { data, errs } = await sendDroppingBadMetafields(ctx, p.title, { ...product, status: "DRAFT" }, async (input) => {
        const d = await gql(target, M_PRODUCT_CREATE, { product: input, media: firstMedia });
        return { data: d, errs: d?.productCreate?.userErrors };
      });

      if (errs && errs.length) {
        counters.failed++;
        onLog(`✕ Failed: ${p.title} — ${errText(errs)}`);
        if (DAILY_VARIANT_LIMIT.test(errText(errs))) variantLimit = { left: 0 };
        await sleep(200);
        continue;
      }

      const newProduct = data?.productCreate?.product;
      if (!newProduct?.id) throw new Error("Shopify didn't return the new product");
      // recorded before anything else is sent, so Undo and a later run know it
      createdId = newProduct.id;
      ctx.record(createdId);
      await ctx.saveCreated();
      await ctx.productLinks?.save(p.id, createdId, { unfinished: true, created: true });
      const sourceVariants = (p.variants?.edges || []).map((e) => e.node);

      // which target media copies which source media (MediaLink), so a later
      // sync knows them: first batch from productCreate's own response
      const mediaPairs = [];
      const created = (newProduct?.media?.nodes || []).filter((n) => n?.id);
      const before = new Set(created.map((n) => n.id));
      mediaPairs.push(...pairAddedMedia(mediaSources.slice(0, MEDIA_BATCH), created));

      // the rest of the media, 50 at a time
      if (newProduct?.id && media.length > MEDIA_BATCH) {
        const rest = media.slice(MEDIA_BATCH);
        const restSources = mediaSources.slice(MEDIA_BATCH);
        for (let i = 0; i < rest.length; i += MEDIA_BATCH) {
          try {
            const { errs: merrs, added } = await addProductMedia(
              ctx,
              newProduct.id,
              rest.slice(i, i + MEDIA_BATCH),
              restSources.slice(i, i + MEDIA_BATCH),
              before,
            );
            mediaPairs.push(...added);
            if (merrs?.length) onLog(`  ⚠ Some images not added to ${p.title} — ${errText(merrs)}`);
          } catch (merr) {
            onLog(`  ⚠ Some images not added to ${p.title} — ${String(merr.message).slice(0, 100)}`);
          }
          await sleep(250);
        }
        onLog(`  + all ${media.length} images and video links added to ${p.title}`);
      }
      if (newProduct?.id) mediaPairs.push(...(await uploadProductMedia(ctx, newProduct.id, p.title, upload, { before })));
      const knownMedia = mediaPairs.filter((pr) => pr.sourceId);
      if (ctx.mediaLinks && knownMedia.length) {
        await ctx.mediaLinks.save(knownMedia).catch(() => {});
      }

      // recreate variants with price / SKU / barcode. productCreate left a
      // $0.00 placeholder variant: if the real variants don't land, the
      // product must not go on sale like that (see below).
      let variantProblem = null;
      if (newProduct?.id && sourceVariants.length) {
        try {
          if (realOptions) {
            const verrs = await bulkCreateVariants(
              ctx,
              newProduct.id,
              await variantInputsFor(ctx, sourceVariants, true),
              "REMOVE_STANDALONE_VARIANT",
            );
            if (verrs?.length) variantProblem = errText(verrs);
          } else {
            // single default variant: update it in place with price / SKU
            const defaultVariantId = newProduct.variants?.edges?.[0]?.node?.id;
            if (defaultVariantId) {
              const verrs = await bulkUpdateVariants(ctx, newProduct.id, [
                {
                  id: defaultVariantId,
                  ...(await variantInputsFor(ctx, [sourceVariants[0]], false))[0],
                },
              ]);
              if (verrs?.length) variantProblem = errText(verrs);
            } else {
              variantProblem = "its variant wasn't returned by Shopify";
            }
          }
        } catch (verr) {
          variantProblem = String(verr.message).slice(0, 100);
        }
      }
      if (variantProblem) {
        // the product exists with a placeholder (or partial) set of variants:
        // it stays the draft it was created as, and is counted as failed. A
        // sync run fixes its variants and gives it the source's status.
        counters.failed++;
        if (DAILY_VARIANT_LIMIT.test(variantProblem)) variantLimit = { left: 0 };
        onLog(
          `✕ Failed: ${p.title} — its variants couldn't be copied (${variantProblem}). Left as a draft; run this again to finish it.`,
        );
        await sleep(200);
        continue;
      }

      // each variant gets its image, as on the source
      if (newProduct?.id) await linkVariantMedia(ctx, newProduct.id, p, mediaPairs);

      // mirror the source: the same sales channels, nothing more. Before the
      // status, so that a product on sale is always a finished one.
      if (newProduct?.id) {
        await mirrorChannels(ctx, p.id, newProduct.id, p.title, !!p.publishedAt);
      }

      if (product.status !== "DRAFT") {
        const notLive = await setProductStatus(ctx, newProduct.id, product.status);
        if (notLive) {
          counters.failed++;
          onLog(`✕ Failed: ${p.title} — copied, but it couldn't be set to ${product.status} (${notLive}). Left as a draft; run this again to finish it.`);
          await sleep(200);
          continue;
        }
      }
      await ctx.productLinks?.save(p.id, newProduct.id, { unfinished: false, created: true });

      counters.created++;
      consume(); // already recorded for Undo above
      onLog(
        `✓ Created: ${p.title} (${sourceVariants.length} variant${sourceVariants.length === 1 ? "" : "s"})`,
      );
      // instant sync: a product new to this store also gets its stock levels
      if (ctx.options?.stockForNewProducts && newProduct?.handle) {
        await copyStockForNewProduct(ctx, p.id, newProduct.handle, p.title);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Error: ${p.title} — ${String(err.message).slice(0, 120)}`);
      // No answer, but it may have been made: nothing here had this handle a
      // moment ago, so a draft that has it now is this run's. Record it.
      if (!createdId && p.handle) {
        const made = await gql(target, Q_TARGET_PRODUCT_BY_HANDLE, { handle: p.handle })
          .then((d) => d?.productByHandle)
          .catch(() => null);
        if (made?.status === "DRAFT" && made.title === p.title && ctx.createdInRun(made)) {
          createdId = made.id;
          ctx.record(createdId);
          await ctx.saveCreated();
          await ctx.productLinks?.save(p.id, createdId, { unfinished: true, created: true }).catch(() => {});
        }
      }
      if (createdId) onLog(`  ⚠ ${p.title} was left as an unfinished draft — run this again to finish it, or Undo to remove it`);
    }

    await sleep(200); // pace writes
  }

  if (variantLimit) {
    onLog(`⚠ Shopify's daily limit for new variants is reached on this store${variantLimit.left ? `, so ${variantLimit.left} more new product(s) were not copied` : ""}. Run this again tomorrow: products already copied are skipped.`);
  }

  if (ctx._productImages && !ctx.dryRun && (limited || counters.failed > failedBefore || !hasQuota())) {
    onLog("  ⚠ not every product was copied, so the images of the others aren't on this store. They come with their product once it is copied; to have them without the products, run a copy with only Files selected.");
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  COLLECTIONS (custom / manual)
// ═════════════════════════════════════════════════════════════════════════════
const Q_COLLECTIONS = `#graphql
  query Collections($cursor: String) {
    collections(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title handle descriptionHtml templateSuffix sortOrder
        seo { title description }
        metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key value type } } }
        image { url altText }
        ruleSet { appliedDisjunctively rules {
          column relation condition
          conditionObject { ... on CollectionRuleMetafieldCondition {
            metafieldDefinition { namespace key ownerType type { name } }
          } }
        } }
        sources { ... on CollectionConditionsSource { inclusion { conditions {
          __typename
          ... on CollectionSourceInclusionConditionProductStatus { relation values matchType }
        } } } }
      } }
    }
  }`;

const Q_TARGET_COLLECTION_BY_HANDLE = `#graphql
  query ColByHandle($handle: String!) {
    collectionByHandle: collectionByIdentifier(identifier: { handle: $handle }) {
      id title createdAt
      image { url altText }
    }
  }`;

const M_COLLECTION_CREATE = `#graphql
  mutation CreateCollection($collection: CollectionCreateInput!) {
    collectionCreate(collection: $collection) {
      collection { id handle }
      userErrors { field message }
    }
  }`;

// #7 — manual collection membership (matched by product handle across stores)
const Q_COLLECTION_PRODUCTS = `#graphql
  query ColProducts($id: ID!, $cursor: String) {
    collection(id: $id) {
      products(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { handle } }
      }
    }
  }`;

const Q_TARGET_PRODUCT_ID_BY_HANDLE = `#graphql
  query TPByHandle($handle: String!) {
    productByHandle: productByIdentifier(identifier: { handle: $handle }) { id }
  }`;

const M_COLLECTION_ADD_PRODUCTS = `#graphql
  mutation AddProducts($id: ID!, $productIds: [ID!]!) {
    collectionAddProducts(id: $id, productIds: $productIds) {
      collection { id }
      userErrors { field message }
    }
  }`;

const M_COLLECTION_UPDATE = `#graphql
  mutation UpdateCollection($collection: CollectionUpdateInput!) {
    collectionUpdate(collection: $collection) {
      collection { id handle }
      userErrors { field message }
    }
  }`;

// Rule-based sources on a target collection — replaced when a smart collection
// is re-synced. Sources with only hand-picked products (a manual collection's
// membership) are left alone.
const Q_TARGET_COLLECTION_SOURCES = `#graphql
  query ColSources($id: ID!) {
    collection(id: $id) {
      sources {
        id
        ... on CollectionConditionsSource { inclusion { conditions { __typename } } }
      }
    }
  }`;

const Q_SHOP_UNITS = `#graphql
  query ShopUnits { shop { currencyCode weightUnit } }`;

// Price and weight rules carry no unit of their own; they're in the source
// store's currency and weight unit.
async function sourceShopUnits(ctx) {
  if (!ctx._sourceUnits) {
    const d = await gql(ctx.source, Q_SHOP_UNITS);
    ctx._sourceUnits = {
      currencyCode: d?.shop?.currencyCode || "USD",
      weightUnit: d?.shop?.weightUnit || "KILOGRAMS",
    };
  }
  return ctx._sourceUnits;
}

const Q_TARGET_MF_DEF_ID = `#graphql
  query TargetMfDefId($identifier: MetafieldDefinitionIdentifierInput!) {
    metafieldDefinition(identifier: $identifier) { id }
  }`;

// For smart-collection rules on metafields: this store's definition of the
// same owner/namespace/key, and this store's copy of a metaobject a rule
// names. Cached for the run. → { metafieldDefinitionIds, metaobjectIds }
async function collectionRuleLookups(ctx, ruleSet) {
  ctx._ruleDefIds ??= new Map();
  ctx._ruleMetaobjectIds ??= new Map();
  for (const r of ruleSet?.rules || []) {
    const def = r.conditionObject?.metafieldDefinition;
    if (!def) continue;
    const k = metafieldDefinitionKey(def);
    if (!ctx._ruleDefIds.has(k)) {
      const d = await gql(ctx.target, Q_TARGET_MF_DEF_ID, {
        identifier: { ownerType: def.ownerType, namespace: def.namespace, key: def.key },
      });
      ctx._ruleDefIds.set(k, d?.metafieldDefinition?.id || null);
    }
    const v = String(r.condition || "");
    if (/^gid:\/\/shopify\/Metaobject\//.test(v) && !ctx._ruleMetaobjectIds.has(v)) {
      ctx._ruleMetaobjectIds.set(v, (await mapGid(ctx, v)) || null);
    }
  }
  return { metafieldDefinitionIds: ctx._ruleDefIds, metaobjectIds: ctx._ruleMetaobjectIds };
}

async function ruleSourceIds(ctx, collectionId) {
  const d = await gql(ctx.target, Q_TARGET_COLLECTION_SOURCES, { id: collectionId });
  return (d?.collection?.sources || [])
    .filter((s) => s.inclusion?.conditions?.length)
    .map((s) => s.id);
}

// #7 — copy a manual collection's product membership, matching products by
// handle across stores. Additive: products already in the target collection are
// left in place (collectionAddProducts never removes), so this is safe to re-run.
// Products of a manual collection, linked after the collection itself was
// written (and counted): a failure here is a warning on that collection, never
// a second count for it nor the end of the Collections step.
// backup: the collection was already here, so which products are added to it is
// kept for Restore
async function linkCollectionProducts(ctx, collectionId, sourceCollection, { backup = false } = {}) {
  try {
    await linkCollectionProductsInner(ctx, collectionId, sourceCollection, backup);
  } catch (err) {
    ctx.onLog(`  ⚠ Products not linked to ${sourceCollection.title} — ${String(err?.message || err).slice(0, 100)}`);
  }
}

async function linkCollectionProductsInner(ctx, collectionId, sourceCollection, backup) {
  const { source, target, onLog } = ctx;

  let cur = null;
  const handles = [];
  do {
    const pd = await gql(source, Q_COLLECTION_PRODUCTS, {
      id: sourceCollection.id,
      cursor: cur,
    });
    const conn = pd?.collection?.products;
    for (const e of conn?.edges ?? []) handles.push(e.node.handle);
    cur = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (cur) await sleep(250);
  } while (cur);

  // products already in this store's collection are not added again
  const already = new Set();
  let read = true;
  try {
    let tcur = null;
    do {
      const td = await gql(target, Q_COLLECTION_PRODUCTS, { id: collectionId, cursor: tcur });
      const conn = td?.collection?.products;
      for (const e of conn?.edges ?? []) already.add(e.node.handle);
      tcur = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
      if (tcur) await sleep(250);
    } while (tcur);
  } catch {
    already.clear(); // unreadable: every product is sent (adding is harmless)
    read = false;
  }
  if (!read && backup) throw new Error("the products already in it couldn't be read, so they can't be backed up");
  const missing = handles.filter((h) => !already.has(h));
  if (handles.length && !missing.length) {
    onLog(`  → all ${handles.length} products already in ${sourceCollection.title}`);
    return;
  }

  const ids = [];
  for (const h of missing) {
    try {
      const tp = await gql(target, Q_TARGET_PRODUCT_ID_BY_HANDLE, {
        handle: h,
      });
      if (tp?.productByHandle?.id) ids.push(tp.productByHandle.id);
    } catch {
      /* product not on target — skip */
    }
  }

  if (backup && !(await ctx.backup.placement(`${collectionId}?products`, sourceCollection.title, { addedProducts: ids }))) return;

  let linked = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    if (!batch.length) continue;
    try {
      const r = await gql(target, M_COLLECTION_ADD_PRODUCTS, {
        id: collectionId,
        productIds: batch,
      });
      const errs = r?.collectionAddProducts?.userErrors;
      if (errs?.length) {
        onLog(`  ⚠ Could not add some products to ${sourceCollection.title} — ${errText(errs)}`);
      } else {
        linked += batch.length;
      }
    } catch (err) {
      onLog(`  ⚠ Could not add some products to ${sourceCollection.title} — ${String(err.message).slice(0, 100)}`);
    }
    await sleep(200);
  }
  if (missing.length) {
    const had = handles.length - missing.length;
    onLog(
      `  → linked ${linked}/${missing.length} products to ${sourceCollection.title}${had ? ` (${had} already there)` : ""}`,
    );
  }
}

async function migrateCollections(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const cols = await fetchAll(source, Q_COLLECTIONS, "collections", {}, (n) =>
    onLog(`Fetched ${n} collections…`),
  );
  onLog(`Total ${cols.length} collections found. Importing…`);

  for (const [i, c] of cols.entries()) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping collections.");
      break;
    }
    if (i % AHEAD === 0) {
      await ctx.prepareTexts(cols.slice(i, i + AHEAD), (x) => x.descriptionHtml, async (x) =>
        !!(await gql(target, Q_TARGET_COLLECTION_BY_HANDLE, { handle: x.handle }))?.collectionByHandle);
    }
    if (!(await ctx.next(c.id, c.title))) continue;
    // one failed lookup fails this collection, not the rest of the step
    let existingCol;
    let collectionMf;
    let units = null;
    try {
      const r = await gql(target, Q_TARGET_COLLECTION_BY_HANDLE, {
        handle: c.handle,
      });
      existingCol = r?.collectionByHandle || null;
      collectionMf = await metafieldsInput(ctx, c, { excludeSeo: true });
      if (c.ruleSet) units = await sourceShopUnits(ctx);
    } catch (err) {
      counters.failed++;
      onLog(`✕ Couldn't check ${c.title} on this store — ${String(err.message).slice(0, 120)}`);
      continue;
    }
    if (ctx.mode === "sync" || !existingCol) c.descriptionHtml = await ctx.moveTextImages(c.descriptionHtml, existingCol);
    const input = {
      title: c.title,
      handle: c.handle,
      descriptionHtml: c.descriptionHtml,
      templateSuffix: c.templateSuffix || null,
      // product order on the collection page (best selling, price, manual…)
      sortOrder: c.sortOrder || undefined,
      seo:
        c.seo && (c.seo.title || c.seo.description)
          ? {
              title: c.seo.title || undefined,
              description: c.seo.description || undefined,
            }
          : undefined,
      metafields: collectionMf,
    };
    let sources = null;
    if (c.ruleSet) {
      let ruleUnits = units;
      try {
        ruleUnits = { ...units, ...(await collectionRuleLookups(ctx, c.ruleSet)) };
      } catch {
        /* lookups failed: metafield rules skip the collection with a reason */
      }
      const built = sourcesFromRuleSet(c.ruleSet, c.title, ruleUnits, statusConditionsFromSources(c.sources));
      if (built.skip) {
        counters.skipped++;
        onLog(`↪︎ Skipped: ${c.title} — ${built.skip}`);
        continue;
      }
      sources = built.sources;
    }
    if (c.image?.url) {
      input.image = { src: c.image.url, altText: c.image.altText || "" };
    }

    // EXISTING collection: sync updates it, migrate skips it.
    if (existingCol) {
      const noted = ctx.inDoubt() && ctx._createdSet.has(existingCol.id);
      if (ctx.mode !== "sync" && (noted || (existingCol.title === c.title && ctx.madeByRun(existingCol)))) {
        // made by this run just before a restart: its channels and products
        if (!noted) ctx.record(existingCol.id);
        await mirrorChannels(ctx, c.id, existingCol.id, c.title, true);
        if (!c.ruleSet) await linkCollectionProducts(ctx, existingCol.id, c);
        ctx.countAsCreated(c.title);
        continue;
      }
      if (ctx.mode !== "sync") {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${c.title}`);
        continue;
      }
      const collection = { ...input, id: existingCol.id };
      // the same file (and alt text) as here already: not sent again
      if (collection.image && !collectionImageNeeded(input.image, existingCol.image)) delete collection.image;
      // smart collections' rules are always sent again (not compared here)
      if (ctx.backup && !(await ctx.backup.placement(existingCol.id, c.title, { channels: await plannedChannelChanges(ctx, c.id, existingCol.id, true) }))) {
        await sleep(180);
        continue;
      }
      if (!sources && (await syncUnchanged(ctx, "collection", existingCol.id, collection))) {
        counters.skipped++;
        onLog(`↪︎ Skipped (unchanged): ${c.title}`);
        await mirrorChannels(ctx, c.id, existingCol.id, c.title, true);
        await linkCollectionProducts(ctx, existingCol.id, c, { backup: !!ctx.backup });
        await sleep(180);
        continue;
      }
      if (
        ctx.backup &&
        !(await ctx.backup.collection(existingCol.id, c.title, input, c.ruleSet || null, statusConditionsFromSources(c.sources)))
      ) {
        await sleep(180);
        continue;
      }
      try {
        if (sources) {
          collection.sourcesToDelete = await ruleSourceIds(ctx, existingCol.id);
          collection.sourcesToCreate = sources;
        }
        // one bad metafield rejects the whole update — keep the rest (as products)
        const { errs: uerrs } = await sendDroppingBadMetafields(ctx, c.title, collection, async (input) => {
          const d = await gql(target, M_COLLECTION_UPDATE, { collection: input });
          return { data: d, errs: d?.collectionUpdate?.userErrors };
        });
        if (uerrs?.length) {
          counters.failed++;
          onLog(`✕ Update failed: ${c.title} — ${errText(uerrs)}`);
        } else {
          counters.updated++;
          onLog(`↻ Updated: ${c.title}`);
          await mirrorChannels(ctx, c.id, existingCol.id, c.title, true);
          if (!c.ruleSet) {
            await linkCollectionProducts(ctx, existingCol.id, c, { backup: !!ctx.backup });
          }
        }
      } catch (err) {
        counters.failed++;
        onLog(
          `✕ Update error: ${c.title} — ${String(err.message).slice(0, 120)}`,
        );
      }
      await sleep(180);
      continue;
    }

    if (!ctx.canCreate()) {
      ctx.notCreated(c.title);
      ctx.planned?.("collection", c.handle); // dry run: later steps treat it as here
      continue;
    }

    try {
      const createInput = sources ? { ...input, sources } : input;
      const { data, errs } = await sendDroppingBadMetafields(ctx, c.title, createInput, async (collection) => {
        const d = await gql(target, M_COLLECTION_CREATE, { collection });
        return { data: d, errs: d?.collectionCreate?.userErrors };
      });
      if (errs?.length) {
        counters.failed++;
        onLog(`✕ Failed: ${c.title} — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.collectionCreate?.collection?.id);
        onLog(`✓ Created: ${c.title}`);

        // #7 — manual collection: copy product membership by handle
        const newCollectionId = data?.collectionCreate?.collection?.id || null;
        if (newCollectionId) {
          await mirrorChannels(ctx, c.id, newCollectionId, c.title, true);
        }
        if (!c.ruleSet && newCollectionId) {
          await linkCollectionProducts(ctx, newCollectionId, c);
        }
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Error: ${c.title} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(180);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  CROSS-STORE REFERENCE REMAPPING
//
//  A *_reference metafield stores a gid ("gid://shopify/MediaImage/123"), or a
//  JSON array of them for list.* types. Those ids are meaningless on the target,
//  so instead of dropping the metafield we resolve the SOURCE gid to what it
//  actually points at (a file's name, a product/collection/page handle, a
//  metaobject's type+handle, a variant's SKU) and look up the equivalent on the
//  TARGET. Anything we can't resolve is dropped rather than written broken.
// ═════════════════════════════════════════════════════════════════════════════
const Q_REFERENCED_NODES = `#graphql
  query RefNodes($ids: [ID!]!) {
    nodes(ids: $ids) {
      __typename
      ... on MediaImage { id image { url } }
      ... on GenericFile { id url }
      ... on Video { id filename sources { url format mimeType } }
      ... on Model3d { id filename sources { url format } }
      ... on ExternalVideo { id originUrl }
      ... on Product { id handle }
      ... on Collection { id handle }
      ... on Page { id handle }
      ... on Article { id handle blog { handle } }
      ... on Metaobject { id handle type }
      ... on ProductVariant { id sku }
    }
  }`;

// NB: no `pages(query:"handle:..")` here either — that filter is unreliable for
// exact handles (same class of bug as menus/blogs). Use a full listing.

const Q_TARGET_METAOBJECT_BY_HANDLE = `#graphql
  query TMetaobjectByHandle($handle: MetaobjectHandleInput!) {
    metaobjectByHandle(handle: $handle) { id }
  }`;

const Q_TARGET_VARIANT_BY_SKU = `#graphql
  query TVariantBySku($q: String!, $cursor: String) {
    productVariants(first: 250, after: $cursor, query: $q) { pageInfo { hasNextPage endCursor } nodes { id sku } }
  }`;

// The ids of this store's variants with exactly this SKU. The search also
// finds similar ones ("AB-1" → "AB-10"), so it is read to its end, or until two
// are found: then it isn't known which one is meant. A search without an end
// is an error, never "not here".
export async function targetVariantsWithSku(ctx, sku) {
  const ids = new Set();
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const conn = (await gql(ctx.target, Q_TARGET_VARIANT_BY_SKU, { q: `sku:${qv(sku)}`, cursor }))?.productVariants;
    for (const v of conn?.nodes || []) if (sameSku(v.sku, sku)) ids.add(v.id);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor || ids.size > 1) return [...ids];
  }
  throw new Error(`too many variants resemble SKU ${sku} to check it`);
}

// matches "file_reference" and "list.file_reference" alike
const REFERENCE_TYPE_RE = /(^|\.)[a-z0-9_]+_reference$/;

// filename/basename → target file gid, built once per run and kept warm as new
// files are uploaded (see migrateFiles). A failed read throws and is not
// cached: an empty index would make the Files step upload everything again,
// and the next lookup tries the read again.
async function getTargetFileIndex(ctx) {
  if (ctx._fileIndex) return ctx._fileIndex;
  const idx = new Map();
  const meta = new Map();
  const tfiles = await fetchAll(ctx.target, Q_FILES, "files");
  for (const tf of tfiles) {
    const { key, contentType } = describeFile(tf);
    if (key && tf.id) {
      idx.set(key, tf.id);
      meta.set(key, { contentType, size: tf.originalFileSize ?? null });
    }
  }
  ctx._fileMeta = ctx._fileMeta || new Map();
  for (const [k, v] of meta) ctx._fileMeta.set(k, v);
  ctx._fileIndex = idx;
  return idx;
}

// handle → target page gid, built once per run and shared with migratePages.
// Like the file index, a failed read throws and is not cached.
async function getTargetPageIndex(ctx) {
  if (ctx._pageIndex) return ctx._pageIndex;
  const idx = new Map();
  const tpages = await fetchAll(ctx.target, Q_TARGET_PAGES_ALL, "pages");
  for (const tp of tpages) idx.set(tp.handle, tp.id);
  ctx._pageIndex = idx;
  return idx;
}

const Q_TARGET_ARTICLE_BY_HANDLE = `#graphql
  query ArticleByHandle($q: String!) {
    articles(first: 25, query: $q) { edges { node { id handle blog { handle } } } }
  }`;

// find the target-store equivalent of a resolved source node
async function findOnTarget(ctx, n) {
  const { target } = ctx;
  switch (n.__typename) {
    case "MediaImage":
    case "GenericFile":
    case "Video":
    case "Model3d":
    case "ExternalVideo": {
      const { key } = describeFile(n);
      if (!key) return null;
      const idx = await getTargetFileIndex(ctx);
      return idx.get(key) || null;
    }
    case "Product": {
      if (!n.handle) return null;
      const d = await gql(target, Q_TARGET_PRODUCT_ID_BY_HANDLE, {
        handle: n.handle,
      });
      return d?.productByHandle?.id || null;
    }
    case "Collection": {
      if (!n.handle) return null;
      const d = await gql(target, Q_TARGET_COLLECTION_BY_HANDLE, {
        handle: n.handle,
      });
      return d?.collectionByHandle?.id || null;
    }
    case "Page": {
      if (!n.handle) return null;
      const idx = await getTargetPageIndex(ctx);
      return idx.get(n.handle) || null;
    }
    case "Article": {
      if (!n.handle) return null;
      const d = await gql(target, Q_TARGET_ARTICLE_BY_HANDLE, {
        q: `handle:${qv(n.handle)}`,
      });
      // Two blogs can each have a post with this handle: match the blog too.
      const hits = (d?.articles?.edges || []).map((e) => e.node).filter((a) => a.handle === n.handle);
      const inBlog = n.blog?.handle ? hits.find((a) => a.blog?.handle === n.blog.handle) : null;
      return (inBlog || (n.blog?.handle ? null : hits[0]))?.id || null;
    }
    case "Metaobject": {
      if (!n.type || !n.handle) return null;
      const d = await gql(target, Q_TARGET_METAOBJECT_BY_HANDLE, {
        handle: { type: n.type, handle: n.handle },
      });
      return d?.metaobjectByHandle?.id || null;
    }
    case "ProductVariant": {
      if (!n.sku) return null;
      const ids = await targetVariantsWithSku(ctx, n.sku);
      return ids.length === 1 ? ids[0] : null;
    }
    default:
      return null; // customer/company/order references etc. aren't mappable
  }
}

// source gid → target gid, memoised for the whole run (reference metafields
// repeat heavily across a catalogue)
async function mapGid(ctx, sourceGid) {
  ctx._gidMap = ctx._gidMap || new Map();
  if (ctx._gidMap.has(sourceGid)) return ctx._gidMap.get(sourceGid);
  let out = null;
  try {
    const d = await gql(ctx.source, Q_REFERENCED_NODES, { ids: [sourceGid] });
    const n = d?.nodes?.[0];
    if (n) out = await findOnTarget(ctx, n);
  } catch {
    out = null;
  }
  // Only hits are cached: a miss may be an item a later step of this run
  // creates (a product pointing at a collection or page), and a cached null
  // would drop every later reference to it too.
  if (out) ctx._gidMap.set(sourceGid, out);
  return out;
}

// remap a whole reference metafield value → { value, unresolved } (value null
// if nothing resolved; a list that partly resolves keeps what did)
async function remapReferenceValue(ctx, type, value) {
  return remapReferenceList(type, value, (g) => mapGid(ctx, g));
}

// Metafields we can recreate on the target, preserving namespace/key/value/type.
// App-reserved namespaces ("app", "app--…") are dropped — only the owning app
// may write them, and including one makes the target reject the whole payload.
// Reference types are remapped to target gids (above). Everything else passes
// through, including the reserved SEO keys global.title_tag /
// global.description_tag — that is how Page and Article SEO migrates at all,
// since neither type has an `seo` field in the Admin API.
// Reserved legacy SEO metafields. Products and Collections expose a real `seo`
// field which we already set, and writing the same data twice in one mutation
// makes Shopify reject the ENTIRE payload — which used to take the product's
// core fields and its variants down with it. Pages and Articles have no `seo`
// field, so for them these metafields ARE the SEO and must be kept.
function isReservedSeoMetafield(m) {
  return (
    m.namespace === "global" &&
    (m.key === "title_tag" || m.key === "description_tag")
  );
}

// Any resource's metafields past the first page, read from the source.
const Q_NODE_MORE_METAFIELDS = `#graphql
  query NodeMoreMetafields($id: ID!, $cursor: String) {
    node(id: $id) {
      ... on HasMetafields {
        metafields(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          edges { node { namespace key value type } }
        }
      }
    }
  }`;

async function metafieldsInput(ctx, node, { excludeSeo = false } = {}) {
  const out = [];
  // Collections, pages, articles, locations… were read with metafields(first: 50)
  // and the rest silently dropped. Page the remainder from the source.
  if (node?.id && node.metafields?.pageInfo?.hasNextPage) {
    try {
      await pageRest(node.metafields, async (cursor) => {
        const d = await gql(ctx.source, Q_NODE_MORE_METAFIELDS, { id: node.id, cursor });
        await sleep(150);
        return d?.node?.metafields;
      });
    } catch (err) {
      ctx.onLog(`  ⚠ ${labelOf(node)}: only the first metafields could be read — ${String(err.message).slice(0, 100)}`);
    }
  }
  for (const e of node?.metafields?.edges || []) {
    const m = e.node;
    const ns = String(m.namespace || "");
    if (ns === "app" || ns.startsWith("app--")) continue;
    if (excludeSeo && isReservedSeoMetafield(m)) continue;

    const type = m.type || "";
    if (REFERENCE_TYPE_RE.test(type)) {
      const { value, unresolved } = await remapReferenceValue(ctx, type, m.value);
      if (!value || unresolved) {
        // Unresolvable on the target right now (all of it, or some gids of a
        // list) — don't write a broken reference. It may point at something a
        // later step of this run copies, so the full source value is retried
        // once every step has run. A list that partly resolved is written
        // short now and rewritten whole by that pass.
        notePendingReference(ctx, {
          kind: "metafield",
          ownerSourceId: node?.id || null,
          label: labelOf(node),
          namespace: m.namespace,
          key: m.key,
          type,
          value: m.value,
        });
        if (!value) continue;
      }
      out.push({ namespace: m.namespace, key: m.key, value, type });
      continue;
    }
    out.push({
      namespace: m.namespace,
      key: m.key,
      value: m.value,
      type,
    });
  }
  return out;
}

function labelOf(node) {
  return String(node?.title || node?.handle || node?.name || "an item");
}

// ── References to items not copied yet ───────────────────────────────────────
// A reference metafield or metaobject field whose target isn't on this store
// yet (a product pointing at a page that runs later, a metaobject pointing at a
// product) used to be dropped without a word. It is logged here and retried by
// retryPendingReferences() once every step of the run has finished.
function notePendingReference(ctx, ref) {
  // without the owner's id (variant metafields) it can't be found again
  if (ref.kind === "metafield" && !ref.ownerSourceId) return;
  ctx._pendingRefs = ctx._pendingRefs || [];
  ctx._pendingRefs.push(ref);
}

// One log line per reference that stays empty (capped, so a big catalogue
// pointing at an uncopied type doesn't flood the log).
function logMissingReference(ctx, ref, state) {
  state.missing++;
  if (state.missing > 50) return;
  const what = ref.kind === "metaobject" ? `field ${ref.key}` : `${ref.namespace}.${ref.key}`;
  ctx.onLog(`  ⚠ ${ref.label}: ${what} left empty — it points at something that isn't on this store.`);
}

const M_PENDING_METAFIELDS_SET = `#graphql
  mutation PendingRefsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id namespace key }
      userErrors { field message }
    }
  }`;

const M_PENDING_METAOBJECT_UPDATE = `#graphql
  mutation PendingRefsMetaobject($id: ID!, $metaobject: MetaobjectUpdateInput!) {
    metaobjectUpdate(id: $id, metaobject: $metaobject) {
      metaobject { id }
      userErrors { field message }
    }
  }`;

// Second pass. Only items this run created (or, in sync mode, items it keeps
// up to date) are written to — a migrate run never edits an item that was
// already on this store.
// The values a sync's late reference pass is about to overwrite, for the
// backup: one row per owner (kind "referenceMetafields", restored like the
// store-metafields backup), taken before any of them is written.
const Q_PENDING_METAFIELDS_BEFORE = `#graphql
  query PendingMetafieldsBefore($id: ID!, $keys: [String!]) {
    node(id: $id) {
      ... on HasMetafields {
        metafields(first: 250, keys: $keys) { edges { node { namespace key value type } } }
      }
    }
  }`;

// → the sets that may be written: one whose current value couldn't be kept is
// left out (logged and counted by the backup recorder).
async function backupPendingMetafields(ctx, sets) {
  if (!ctx.backup || ctx.mode !== "sync") return sets;
  const unkept = new Set();
  const byOwner = new Map();
  for (const m of sets) {
    if (ctx._createdSet?.has(m.ownerId)) continue; // made by this run: nothing to put back
    if (!byOwner.has(m.ownerId)) byOwner.set(m.ownerId, []);
    byOwner.get(m.ownerId).push(m);
  }
  for (const [ownerId, list] of byOwner) {
    try {
      // read in chunks of 250 keys (the connection's page size), so an owner
      // with more pending references still has every one backed up
      const current = [];
      for (const part of chunk(list, 250)) {
        const d = await gql(ctx.target, Q_PENDING_METAFIELDS_BEFORE, {
          id: ownerId,
          keys: part.map((m) => `${m.namespace}.${m.key}`),
        });
        current.push(...(d?.node?.metafields?.edges || []).map((e) => e.node));
      }
      const cur = new Map(current.map((c) => [`${c.namespace}.${c.key}`, c.value]));
      const changing = list.filter((m) => cur.get(`${m.namespace}.${m.key}`) !== m.value);
      if (!changing.length) continue;
      const kept = await ctx.backup.raw("referenceMetafields", ownerId, list[0].label || "references", {
        metafields: metafieldBefore(changing, current),
      });
      if (!kept) unkept.add(ownerId);
    } catch (err) {
      unkept.add(ownerId);
      ctx.backup.failed(`references of ${list[0].label || ownerId}`, err);
    }
  }
  return sets.filter((m) => !unkept.has(m.ownerId));
}

// A metaobject entry the metaobjects step couldn't create because a
// reference field (e.g. a required one) pointed at an item a later step
// copied: created now, with every reference that resolves, against the
// metaobjects quota.
async function createDeferredMetaobject(ctx, entry, refs, state) {
  const { counters, onLog } = ctx;
  if (ctx.quotaLeft("metaobjects") <= 0) {
    counters.skipped++;
    onLog(`↪︎ Skipped (quota reached, not created): ${entry.label}`);
    return "skipped";
  }
  // entry.fields can already hold the partly resolved value of a list
  // reference field; the full value replaces it (a key sent twice is rejected)
  const fields = entry.fields.filter((f) => !refs.some((r) => r.key === f.key));
  for (const r of refs) {
    const { value, unresolved } = await remapReferenceValue(ctx, r.type, r.value);
    if (value) fields.push({ key: r.key, value });
    if (!value || unresolved) logMissingReference(ctx, r, state);
  }
  const metaobject = { type: entry.type, handle: entry.handle, fields };
  try {
    let data = await gql(ctx.target, M_METAOBJECT_CREATE, {
      metaobject: entry.caps ? { ...metaobject, capabilities: entry.caps } : metaobject,
    });
    let errs = data?.metaobjectCreate?.userErrors;
    if (entry.caps && errs?.length && /capabilit|publishable|online ?store/i.test(errText(errs))) {
      data = await gql(ctx.target, M_METAOBJECT_CREATE, { metaobject });
      errs = data?.metaobjectCreate?.userErrors;
    }
    if (errs?.length) {
      counters.failed++;
      onLog(`✕ ${entry.label} — ${errText(errs)}`);
      return "failed";
    }
    counters.created++;
    ctx.consumeAs("metaobjects", data?.metaobjectCreate?.metaobject?.id);
    onLog(`✓ ${entry.label} created now that the items it points at are here`);
    return "created";
  } catch (err) {
    counters.failed++;
    onLog(`✕ ${entry.label} — ${String(err.message).slice(0, 100)}`);
    return "failed";
  }
}

async function retryPendingReferences(ctx) {
  const pending = ctx._pendingRefs || [];
  if (!pending.length || ctx.dryRun) return;
  ctx._pendingRefs = [];
  // one noted again by the part of the run after a restart counts once
  const seen = new Set();
  const once = pending.filter((r) => {
    const k = [r.kind, r.ownerSourceId, r.metaobjectType, r.handle, r.namespace, r.key].join("|");
    return !seen.has(k) && seen.add(k);
  });
  pending.splice(0, pending.length, ...once);
  // Product images and pages made during the run are on the store now;
  // rebuild the lookups that were cached before they existed.
  ctx._fileIndex = null;
  ctx._pageIndex = null;
  ctx.onLog(`── REFERENCES ──`);
  ctx.onLog(`Checking ${pending.length} reference(s) that pointed at items not on this store when they were copied…`);
  const writable = (gid) => ctx.mode === "sync" || ctx._createdSet?.has(gid);
  let linked = 0;
  let failed = 0;
  const state = { missing: 0 };

  // metafields, grouped into metafieldsSet batches of 25
  let sets = [];
  // store metafields this pass creates count against the "metafields" quota
  // (the step that runs last is not the one they belong to)
  let newShopKeys = 0;
  for (const r of pending.filter((x) => x.kind === "metafield")) {
    if (ctx.shouldStop?.()) break;
    // store metafields: the owner is this store itself; a migrate run only
    // fills keys this store didn't have before the run
    const shopRef = isShopGid(r.ownerSourceId);
    const ownerId = shopRef ? await targetShopId(ctx) : await mapGid(ctx, r.ownerSourceId);
    if (!ownerId) continue;
    const shopKey = `${r.namespace}.${r.key}`;
    const createsShopKey = shopRef && ctx._shopKeysNew?.has(shopKey) && !ctx._shopKeysWritten?.has(shopKey);
    const shopWritable = createsShopKey
      ? ctx.quotaLeft("metafields") > newShopKeys
      : ctx.mode === "sync" || ctx._shopKeysWritten?.has(shopKey);
    if (shopRef ? !shopWritable : !writable(ownerId)) continue;
    const { value, unresolved } = await remapReferenceValue(ctx, r.type, r.value);
    if (!value || unresolved) logMissingReference(ctx, r, state);
    if (!value) continue;
    if (createsShopKey) newShopKeys++;
    sets.push({ ownerId, namespace: r.namespace, key: r.key, type: r.type, value, label: r.label, shopRef, createsShopKey });
  }
  sets = await backupPendingMetafields(ctx, sets);
  // store metafields in their own batches, so a new one can be recorded for Undo
  const batches = [...chunk(sets.filter((m) => !m.shopRef), 25), ...chunk(sets.filter((m) => m.shopRef), 25)];
  for (const batch of batches) {
    if (!(await ctx.next(batch.map((m) => `${m.ownerId}.${m.namespace}.${m.key}`).join()))) continue;
    try {
      // metafieldsSet is all-or-nothing: one bad entry no longer costs the
      // other 24 (only the entries Shopify names are left out)
      const res = await metafieldsSetDroppingBad(
        ctx,
        M_PENDING_METAFIELDS_SET,
        batch,
        ({ label, shopRef, createsShopKey, ...m }) => (void label, void shopRef, void createsShopKey, m),
      );
      linked += res.written.length;
      failed += res.failed.length;
      if (res.failed.length) {
        ctx.onLog(`  ⚠ References not linked (${res.failed.map((f) => f.m.label).slice(0, 3).join(", ")}…) — ${res.failed[0].message}`);
      }
      for (const { m, id } of res.written) {
        // a store metafield made by this pass (not already written, and
        // recorded, by Store metafields): billed as a metafield, kept for Undo
        if (m.createsShopKey) {
          ctx.consumeAs("metafields", id ? metafieldUndoGid(id, m.ownerId, m.namespace, m.key) : null);
          ctx._shopKeysWritten?.add(`${m.namespace}.${m.key}`);
        }
      }
    } catch (err) {
      failed += batch.length;
      ctx.onLog(`  ⚠ References not linked — ${String(err.message).slice(0, 100)}`);
    }
    await sleep(200);
  }

  // metaobject fields, one update per entry
  const byEntry = new Map();
  for (const r of pending.filter((x) => x.kind === "metaobject")) {
    const k = `${r.metaobjectType}/${r.handle}`;
    if (!byEntry.has(k)) byEntry.set(k, []);
    byEntry.get(k).push(r);
  }
  for (const refs of byEntry.values()) {
    if (ctx.shouldStop?.()) break;
    const { metaobjectType, handle, label } = refs[0];
    if (!(await ctx.next(label))) continue;
    let id = null;
    try {
      const d = await gql(ctx.target, Q_TARGET_METAOBJECT_BY_HANDLE, { handle: { type: metaobjectType, handle } });
      id = d?.metaobjectByHandle?.id || null;
    } catch {
      id = null;
    }
    const deferred = !id ? ctx._deferredMetaobjects?.get(`${metaobjectType}/${handle}`) : null;
    if (deferred) {
      ctx._deferredMetaobjects.delete(deferred.label);
      const r = await createDeferredMetaobject(ctx, deferred, refs, state);
      if (r === "created") linked += refs.length;
      await sleep(160);
      continue;
    }
    if (!id || !writable(id)) continue;
    const fields = [];
    for (const r of refs) {
      const { value, unresolved } = await remapReferenceValue(ctx, r.type, r.value);
      if (value) fields.push({ key: r.key, value });
      if (!value || unresolved) logMissingReference(ctx, r, state);
    }
    if (!fields.length) continue;
    try {
      const d = await gql(ctx.target, M_PENDING_METAOBJECT_UPDATE, { id, metaobject: { fields } });
      const errs = d?.metaobjectUpdate?.userErrors || [];
      if (errs.length) {
        failed += fields.length;
        ctx.onLog(`  ⚠ ${label}: references not linked — ${errText(errs)}`);
      } else {
        linked += fields.length;
      }
    } catch (err) {
      failed += fields.length;
      ctx.onLog(`  ⚠ ${label}: references not linked — ${String(err.message).slice(0, 100)}`);
    }
    await sleep(160);
  }

  const missing = state.missing;
  if (missing > 50) ctx.onLog(`  … and ${missing - 50} more left empty.`);
  ctx.onLog(
    `References: ${linked} linked` +
      (missing ? ` · ${missing} still point at items that aren't on this store (left empty — copy those items, then run again)` : "") +
      (failed ? ` · ${failed} refused by Shopify` : ""),
  );
}

// ═════════════════════════════════════════════════════════════════════════════
//  PAGES
// ═════════════════════════════════════════════════════════════════════════════
const Q_PAGES = `#graphql
  query Pages($cursor: String) {
    pages(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title handle body isPublished publishedAt templateSuffix
        metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key value type } } }
      } }
    }
  }`;

const M_PAGE_CREATE = `#graphql
  mutation CreatePage($page: PageCreateInput!) {
    pageCreate(page: $page) {
      page { id handle }
      userErrors { field message }
    }
  }`;

const M_PAGE_UPDATE = `#graphql
  mutation UpdatePage($id: ID!, $page: PageUpdateInput!) {
    pageUpdate(id: $id, page: $page) {
      page { id handle }
      userErrors { field message }
    }
  }`;

const Q_TARGET_PAGES_ALL = `#graphql
  query TargetPages($cursor: String) {
    pages(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id handle } }
    }
  }`;

async function migratePages(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const pages = await fetchAll(source, Q_PAGES, "pages", {}, (n) =>
    onLog(`Fetched ${n} pages…`),
  );
  onLog(`Total ${pages.length} pages found. Importing…`);

  // handle → id map of EXISTING target pages (reliable exact match, unlike the
  // search `query:` filter which can miss on exact handles). Shared with the
  // reference remapper so it's only fetched once per run. Unreadable: the step
  // stops rather than create every page a second time.
  let targetPageMap;
  try {
    targetPageMap = await getTargetPageIndex(ctx);
  } catch (err) {
    throw new Error(`couldn't list this store's pages, so none were copied (to avoid duplicates) — ${String(err.message).slice(0, 100)}`);
  }

  for (const [i, pg] of pages.entries()) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping pages.");
      break;
    }
    if (i % AHEAD === 0) await ctx.prepareTexts(pages.slice(i, i + AHEAD), (x) => x.body, (x) => targetPageMap.has(x.handle));
    if (!(await ctx.next(pg.id, pg.title))) continue;
    if (ctx.mode === "sync" || !targetPageMap.get(pg.handle)) pg.body = await ctx.moveTextImages(pg.body, targetPageMap.get(pg.handle));
    const pageMf = await metafieldsInput(ctx, pg);
    const pageBody = {
      title: pg.title,
      handle: pg.handle,
      body: pg.body,
      isPublished: pg.isPublished,
      publishDate: pg.publishedAt || undefined,
      templateSuffix: pg.templateSuffix || null,
      ...(pageMf.length ? { metafields: pageMf } : {}),
    };

    // find existing page by exact handle (in-memory map)
    const existingPageId = targetPageMap.get(pg.handle) || null;

    if (existingPageId) {
      if (ctx.mode !== "sync") {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${pg.title}`);
        await sleep(160);
        continue;
      }
      if (ctx.backup && !(await ctx.backup.page(existingPageId, pg.title, pageBody))) {
        await sleep(160);
        continue;
      }
      try {
        const { errs: uerrs } = await sendDroppingBadMetafields(ctx, pg.title, pageBody, async (page) => {
          const d = await gql(target, M_PAGE_UPDATE, { id: existingPageId, page });
          return { data: d, errs: d?.pageUpdate?.userErrors };
        });
        if (uerrs?.length) {
          counters.failed++;
          onLog(`✕ Update failed: ${pg.title} — ${errText(uerrs)}`);
        } else {
          counters.updated++;
          onLog(`↻ Updated: ${pg.title}`);
        }
      } catch (err) {
        counters.failed++;
        onLog(
          `✕ Update error: ${pg.title} — ${String(err.message).slice(0, 120)}`,
        );
      }
      await sleep(160);
      continue;
    }

    if (!ctx.canCreate()) {
      ctx.notCreated(pg.title);
      continue;
    }

    try {
      const { data, errs } = await sendDroppingBadMetafields(ctx, pg.title, pageBody, async (page) => {
        const d = await gql(target, M_PAGE_CREATE, { page });
        return { data: d, errs: d?.pageCreate?.userErrors };
      });
      if (errs?.length) {
        counters.failed++;
        onLog(`✕ Failed: ${pg.title} — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.pageCreate?.page?.id);
        // later steps (menus, references) find it by handle
        if (data?.pageCreate?.page?.id) targetPageMap.set(pg.handle, data.pageCreate.page.id);
        onLog(`✓ Created: ${pg.title}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Error: ${pg.title} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(160);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  FILES (media library) — re-upload by original URL
// ═════════════════════════════════════════════════════════════════════════════
const Q_FILES = `#graphql
  query Files($cursor: String) {
    files(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        alt
        ... on MediaImage { id image { url } }
        ... on GenericFile { id url originalFileSize }
        ... on Video { id filename sources { url format mimeType fileSize } originalSource { url format mimeType fileSize } }
        ... on Model3d { id filename sources { url format mimeType filesize } originalSource { url format mimeType filesize } }
        ... on ExternalVideo { id originUrl }
      } }
    }
  }`;

const M_FILE_CREATE = `#graphql
  mutation CreateFiles($files: [FileCreateInput!]!) {
    fileCreate(files: $files) {
      files { id }
      userErrors { field message }
    }
  }`;

// MediaImage/GenericFile expose no filename, so dedupe on the CDN url's
// basename ("…/files/hero.jpg?v=1" → "hero.jpg"), which Shopify preserves on
// re-upload. Video/Model3d DO have a filename, which is more reliable.
function fileKeyFromUrl(url) {
  try {
    return new URL(url).pathname.split("/").pop() || null;
  } catch {
    return String(url).split("?")[0].split("/").pop() || null;
  }
}

// Identify a File node for cross-store matching, and describe how to re-upload
// it. Videos and 3D models aren't fetchable from `url` — their downloadable
// bytes live under `sources[].url` — which is why they used to be skipped.
function describeFile(f) {
  if (f.image?.url) {
    return { key: fileKeyFromUrl(f.image.url), source: f.image.url, contentType: "IMAGE" };
  }
  if (f.url) {
    return { key: fileKeyFromUrl(f.url), source: f.url, contentType: "FILE" };
  }
  if (f.sources?.length) {
    // prefer an mp4 for video; otherwise just take the first source
    const pick =
      f.sources.find((s) => /mp4/i.test(s.format || s.mimeType || "")) ||
      f.sources[0];
    const isModel = /glb|usdz/i.test(pick.format || "");
    return {
      key: f.filename || fileKeyFromUrl(pick.url),
      source: pick.url,
      contentType: isModel ? "MODEL_3D" : "VIDEO",
    };
  }
  if (f.originUrl) {
    return { key: f.originUrl, source: f.originUrl, contentType: "EXTERNAL_VIDEO" };
  }
  return { key: null, source: null, contentType: null };
}

// Ids of source files that are a product's images/media. Those are copied
// with their product (productCreate media); uploading them here as well put
// every product image into the target's Files twice.
const Q_FILES_USED_IN_PRODUCTS = `#graphql
  query FilesInProducts($cursor: String) {
    files(first: 250, after: $cursor, query: "used_in:product") {
      pageInfo { hasNextPage endCursor }
      edges { node { id } }
    }
  }`;

// media of the products a narrowed run copies (product media ids are the
// same gids as their Files entries). A product holds at most 250 media, so
// one page covers all of it; 3 products a page keeps the query cost low.
const Q_FILTERED_PRODUCT_MEDIA = `#graphql
  query FilteredProductMedia($query: String, $cursor: String) {
    products(first: 3, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      edges { node { media(first: 250) { nodes { id } } } }
    }
  }`;

// Same name on the target but plainly a different file: another kind of file,
// or (generic files, whose size is exact bytes) another size.
function sameNameDifferentFile(meta, contentType, size) {
  if (!meta) return false;
  if (meta.contentType && contentType && meta.contentType !== contentType) return true;
  return meta.size != null && size != null && String(meta.size) !== String(size);
}

async function migrateFiles(ctx) {
  const { source, target, onLog, counters, hasQuota, consume } = ctx;
  let files = await fetchAll(source, Q_FILES, "files", {}, (n) =>
    onLog(`Fetched ${n} files…`),
  );
  // Only when products are part of this run — otherwise the Files copy is the
  // only way those images reach this store. When the products step is
  // narrowed to some products, only THEIR images are left out: the other
  // products' images would otherwise never be copied.
  if (ctx.types?.includes("products")) {
    try {
      const used = new Set(
        ctx.productQuery
          ? (await fetchAll(source, Q_FILTERED_PRODUCT_MEDIA, "products", { query: ctx.productQuery })).flatMap(
              (p) => (p.media?.nodes || []).map((m) => m.id),
            )
          : (await fetchAll(source, Q_FILES_USED_IN_PRODUCTS, "files")).map((n) => n.id),
      );
      const before = files.length;
      files = files.filter((f) => !f.id || !used.has(f.id));
      const n = before - files.length;
      if (n) {
        counters.skipped += n;
        ctx._productImages = n; // migrateProducts says so when some are left out
        onLog(`↪︎ ${n} file(s) are product images: each one comes with its product, not into Files.`);
      }
    } catch (err) {
      onLog(`  ⚠ Couldn't tell which files are product images — ${String(err.message).slice(0, 100)}`);
    }
  }
  onLog(`Total ${files.length} files found. Importing…`);

  // existing target files, so a re-run doesn't duplicate the media library.
  // Unreadable: the step stops rather than upload every file a second time.
  let targetIndex;
  try {
    targetIndex = await getTargetFileIndex(ctx);
  } catch (err) {
    throw new Error(`couldn't list this store's files, so none were copied (to avoid duplicates) — ${String(err.message).slice(0, 100)}`);
  }
  const existingKeys = new Set(targetIndex.keys());
  onLog(`${existingKeys.size} file(s) already on target.`);

  for (const f of files) {
    if (!hasQuota()) {
      onLog("Quota reached — stopping files.");
      break;
    }
    if (f.id && !(await ctx.next(f.id, f.alt || "A file"))) continue;
    const { key, source: url, contentType } = describeFile(f);
    if (!url) {
      counters.skipped++;
      onLog("↪︎ Skipped file (no downloadable source)");
      continue;
    }
    if (key && existingKeys.has(key)) {
      if (!sameNameDifferentFile(ctx._fileMeta?.get(key), contentType, f.originalFileSize ?? null)) {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${key}`);
        continue;
      }
      // copied by an earlier run under the name Shopify gave it
      const copy = renamedCopyKey(key, ctx._fileMeta, contentType, f.originalFileSize ?? null);
      if (copy) {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists as ${copy}): ${key}`);
        continue;
      }
      onLog(`  ⚠ ${key}: a different file with this name is already here — uploading this one too (Shopify gives it a new name).`);
    }
    // Shopify accepts an IMAGE or generic FILE straight from a URL, but a
    // VIDEO or MODEL_3D has to be pushed through stagedUploadsCreate — handing
    // it another store's CDN URL is always rejected ("Invalid video url").
    // So the file is downloaded and uploaded to this store first
    // (app/media-transfer.server.js); one too big or unreachable is skipped
    // with the reason. EXTERNAL_VIDEO (YouTube/Vimeo) is just a link.
    let originalSource = url;
    if (contentType === "VIDEO" || contentType === "MODEL_3D") {
      const kind = contentType === "VIDEO" ? "video" : "3D model";
      if (!ctx.canCreate()) {
        ctx.notCreated(`${kind}${key ? `: ${key}` : ""}`);
        continue;
      }
      const src = pickUploadSource({ ...f, mediaContentType: contentType });
      const up = src.skip ? { error: src.skip } : await rehostMedia(gql, target, src);
      if (up.error) {
        counters.skipped++;
        onLog(`↪︎ Skipped ${kind}${key ? `: ${key}` : ""} — ${up.error}; upload it in this store's Content › Files.`);
        continue;
      }
      originalSource = up.resourceUrl;
    }
    try {
      const data = await gql(target, M_FILE_CREATE, {
        files: [
          {
            originalSource,
            alt: f.alt || "",
            contentType,
          },
        ],
      });
      const errs = data?.fileCreate?.userErrors;
      if (errs?.length) {
        counters.failed++;
        onLog(`✕ File failed — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.fileCreate?.files?.[0]?.id);
        const newId = data?.fileCreate?.files?.[0]?.id;
        // the same picture inside a text uses this file, not a second copy
        if (newId && contentType === "IMAGE") await ctx.mediaLinks?.save([{ sourceId: textImageKey(url), targetId: newId }]).catch(() => {});
        if (key) {
          existingKeys.add(key);
          if (newId) targetIndex.set(key, newId); // resolvable by later references
        }
        onLog(`✓ File uploaded${key ? `: ${key}` : ""} (${contentType})`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ File error — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(220);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  METAOBJECTS
// ═════════════════════════════════════════════════════════════════════════════
// access, capabilities and display name: copied with the definition
const MO_DEF_SETTINGS = `
  description displayNameKey
  access { storefront customerAccount }
  capabilities {
    publishable { enabled }
    translatable { enabled }
    renderable { enabled data { metaTitleKey metaDescriptionKey } }
    onlineStore { enabled data { urlHandle canCreateRedirects } }
  }`;
const Q_METAOBJECT_DEFS = `#graphql
  query Defs($cursor: String) {
    metaobjectDefinitions(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id type name
        ${MO_DEF_SETTINGS}
        fieldDefinitions { key name type { name } required }
      } }
    }
  }`;

const Q_SOURCE_METAOBJECT_DEF = `#graphql
  query SourceDef($id: ID!) {
    metaobjectDefinition(id: $id) {
      id type name
      ${MO_DEF_SETTINGS}
      fieldDefinitions { key name description type { name } required validations { name value } }
    }
  }`;

const Q_TARGET_DEF_FIELDS = `#graphql
  query TargetDefFields($id: ID!) {
    metaobjectDefinition(id: $id) { id fieldDefinitions { key } }
  }`;

const Q_TARGET_METAOBJECT_DEF_BY_TYPE = `#graphql
  query TargetDefByType($type: String!) {
    metaobjectDefinitionByType(type: $type) { id }
  }`;

// Reference definitions name their allowed metaobject type by DEFINITION ID in
// a validation, and that id belongs to the source store — sending it as-is made
// the target reject the whole definition. Map it to the target's definition of
// the same type, creating that definition first when the target lacks it.
const DEF_ID_VALIDATIONS = new Set([
  "metaobject_definition_id",
  "metaobject_definition_ids",
]);

// A definition still being created further up the chain (a type that
// references itself, or A → B → A): its id doesn't exist yet. The field
// pointing at it is added once it does (flushDeferredDefFields).
const DEF_PENDING = Symbol("definition being created");

async function targetDefIdFor(ctx, sourceDefId, seenArg = null) {
  const seen = seenArg || new Set();
  ctx._defIdMap = ctx._defIdMap || new Map();
  if (ctx._defIdMap.has(sourceDefId)) return ctx._defIdMap.get(sourceDefId);
  if (seen.has(sourceDefId)) return DEF_PENDING; // self/cyclic reference
  seen.add(sourceDefId);

  let out = null;
  try {
    const s = await gql(ctx.source, Q_SOURCE_METAOBJECT_DEF, { id: sourceDefId });
    const def = s?.metaobjectDefinition;
    if (def) {
      const t = await gql(ctx.target, Q_TARGET_METAOBJECT_DEF_BY_TYPE, {
        type: def.type,
      });
      out = t?.metaobjectDefinitionByType?.id || null;
      // Shopify's standard types (shopify--…) are used by their id on this
      // store, never created by an app
      if (!out && !isReservedNamespace(def.type)) out = await createTargetMetaobjectDef(ctx, def, seen);
    }
  } catch {
    out = null;
  }
  ctx._defIdMap.set(sourceDefId, out);
  // the outermost call: every definition of the chain exists now, so the
  // reference fields that had to wait for one can be added
  if (!seenArg) await flushDeferredDefFields(ctx);
  return out;
}

const M_METAOBJECT_DEF_UPDATE = `#graphql
  mutation DefUpdate($id: ID!, $definition: MetaobjectDefinitionUpdateInput!) {
    metaobjectDefinitionUpdate(id: $id, definition: $definition) {
      metaobjectDefinition { id }
      userErrors { field message }
    }
  }`;

// Reference fields left out of a definition because the type they point at
// was still being created: added with metaobjectDefinitionUpdate now that
// every id exists.
async function flushDeferredDefFields(ctx) {
  const list = ctx._deferredDefFields || [];
  ctx._deferredDefFields = [];
  for (const { defId, type, fd } of list) {
    const validations = await remapValidations(ctx, fd.validations, new Set());
    if (!Array.isArray(validations)) {
      ctx.onLog(`  ⚠ ${type}.${fd.key} left out — its referenced type couldn't be created on this store`);
      continue;
    }
    try {
      const d = await gql(ctx.target, M_METAOBJECT_DEF_UPDATE, {
        id: defId,
        definition: { fieldDefinitions: [{ create: fieldDefinitionInput(fd, validations) }] },
      });
      const e = d?.metaobjectDefinitionUpdate?.userErrors;
      if (e?.length) ctx.onLog(`  ⚠ ${type}.${fd.key} not added — ${errText(e)}`);
      else ctx.onLog(`  + ${type}.${fd.key} added (it refers to a type created in this run)`);
    } catch (err) {
      ctx.onLog(`  ⚠ ${type}.${fd.key} not added — ${String(err.message).slice(0, 100)}`);
    }
  }
}

function fieldDefinitionInput(fd, validations) {
  return {
    key: fd.key,
    name: fd.name,
    type: fd.type.name,
    required: fd.required,
    ...(fd.description ? { description: fd.description } : {}),
    ...(validations.length ? { validations } : {}),
  };
}

async function remapValidations(ctx, validations, seen) {
  const out = [];
  for (const v of validations || []) {
    if (!DEF_ID_VALIDATIONS.has(v.name)) {
      out.push({ name: v.name, value: v.value });
      continue;
    }
    if (v.name === "metaobject_definition_id") {
      const id = await targetDefIdFor(ctx, v.value, seen);
      if (id === DEF_PENDING) return DEF_PENDING;
      if (!id) return null;
      out.push({ name: v.name, value: id });
    } else {
      let ids;
      try {
        ids = JSON.parse(v.value);
      } catch {
        return null;
      }
      const mapped = [];
      for (const sid of ids || []) {
        const id = await targetDefIdFor(ctx, sid, seen);
        if (id === DEF_PENDING) return DEF_PENDING;
        if (id) mapped.push(id);
      }
      if (!mapped.length) return null;
      out.push({ name: v.name, value: JSON.stringify(mapped) });
    }
  }
  return out;
}

// Returns the new definition id, or null. Field definitions whose reference
// can't be resolved are left out so the rest of the definition still lands.
async function createTargetMetaobjectDef(ctx, def, seen = new Set()) {
  const fieldDefinitions = [];
  const deferred = [];
  for (const fd of def.fieldDefinitions || []) {
    const validations = await remapValidations(ctx, fd.validations, seen);
    if (validations === DEF_PENDING) {
      // points back at a type still being created: added once it exists
      deferred.push(fd);
      continue;
    }
    if (validations === null) {
      ctx.onLog(
        `  ⚠ ${def.type}.${fd.key} left out — its referenced type couldn't be created on this store`,
      );
      continue;
    }
    fieldDefinitions.push(fieldDefinitionInput(fd, validations));
  }
  const base = { type: def.type, name: def.name, fieldDefinitions };
  const extras = metaobjectDefinitionExtras(def, new Set(fieldDefinitions.map((f) => f.key)));
  let d = await gql(ctx.target, M_METAOBJECT_DEF_CREATE, {
    definition: { ...base, ...extras },
  });
  let errs = d?.metaobjectDefinitionCreate?.userErrors;
  // a setting this store won't take (e.g. a web-page URL already in use)
  // must not cost the definition and every entry under it
  if (errs?.length && !/taken|exists|in use/i.test(errText(errs)) && Object.keys(extras).length) {
    ctx.onLog(`  ⚠ ${def.type}: settings not copied — ${errText(errs)}`);
    d = await gql(ctx.target, M_METAOBJECT_DEF_CREATE, { definition: base });
    errs = d?.metaobjectDefinitionCreate?.userErrors;
  }
  if (errs?.length) {
    // lost a race with another create of the same type — look it up instead
    if (/taken|exists|in use/i.test(errText(errs))) {
      const t = await gql(ctx.target, Q_TARGET_METAOBJECT_DEF_BY_TYPE, {
        type: def.type,
      });
      return t?.metaobjectDefinitionByType?.id || null;
    }
    ctx.onLog(`✕ Definition failed: ${def.type} — ${errText(errs)}`);
    return null;
  }
  const id = d?.metaobjectDefinitionCreate?.metaobjectDefinition?.id || null;
  if (id) {
    ctx.record(id); // for Undo (no quota)
    ctx.onLog(`✓ Definition ready: ${def.type}`);
    ctx._deferredDefFields = ctx._deferredDefFields || [];
    for (const fd of deferred) ctx._deferredDefFields.push({ defId: id, type: def.type, fd });
  }
  return id;
}

const Q_METAOBJECTS_BY_TYPE = `#graphql
  query Objs($type: String!, $cursor: String) {
    metaobjects(type: $type, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id handle fields { key value }
        capabilities { publishable { status } onlineStore { templateSuffix } }
      } }
    }
  }`;

const M_METAOBJECT_DEF_CREATE = `#graphql
  mutation DefCreate($definition: MetaobjectDefinitionCreateInput!) {
    metaobjectDefinitionCreate(definition: $definition) {
      metaobjectDefinition { id type }
      userErrors { field message }
    }
  }`;

// sync mode: an entry that is already here gets the source's field values
const M_METAOBJECT_UPSERT = `#graphql
  mutation ObjUpsert($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) {
    metaobjectUpsert(handle: $handle, metaobject: $metaobject) {
      metaobject { id }
      userErrors { field message }
    }
  }`;

const M_METAOBJECT_CREATE = `#graphql
  mutation ObjCreate($metaobject: MetaobjectCreateInput!) {
    metaobjectCreate(metaobject: $metaobject) {
      metaobject { id handle }
      userErrors { field message }
    }
  }`;

// A metaobject field value references another store resource if it is a bare
// gid ("gid://…") or a JSON array of gids ('["gid://…", …]', as list-reference
// fields store them). Those gids don't map across stores, so the field is
// dropped instead of writing a broken reference.
function hasCrossStoreGid(value) {
  const s = String(value || "").trim();
  if (/^gid:\/\//.test(s)) return true;
  if (s.startsWith("[") && s.includes("gid://")) {
    try {
      const arr = JSON.parse(s);
      return (
        Array.isArray(arr) && arr.some((v) => /^gid:\/\//.test(String(v || "")))
      );
    } catch {
      return true; // looks like a gid array but won't parse — safest to drop
    }
  }
  return false;
}

async function migrateMetaobjects(ctx) {
  const { source, target, onLog, counters, hasQuota, consume } = ctx;
  const defs = await fetchAll(
    source,
    Q_METAOBJECT_DEFS,
    "metaobjectDefinitions",
    {},
    (n) => onLog(`Fetched ${n} metaobject definitions…`),
  );
  onLog(`Total ${defs.length} metaobject definitions found.`);

  for (const def of defs) {
    // Shopify's own standard metaobject types (shopify--color-pattern,
    // shopify--flavor, …) are present on every store and cannot be created by
    // an app. This path had no reserved-type filter at all, so every run
    // carrying them logged an error and finished "partial".
    if (isReservedNamespace(def.type)) {
      onLog(`↪︎ Standard definition (already on every store): ${def.type}`);
      continue;
    }
    // find or create the definition on target (incl. any types it references)
    await ctx.closeItem();
    const targetDefId = await targetDefIdFor(ctx, def.id);
    if (!targetDefId) {
      // entries would all fail without the definition: each one is a failure
      let n = 0;
      try {
        n = (await fetchAll(source, Q_METAOBJECTS_BY_TYPE, "metaobjects", { type: def.type })).length;
      } catch (err) {
        if (err.stopped) throw err;
        n = 0;
      }
      if (ctx.dryRun) {
        // a preview can't make the definition: it and its entries would be created
        counters.created += n;
        onLog(`• Would create definition ${def.type} and its ${n} entr${n === 1 ? "y" : "ies"}`);
        continue;
      }
      counters.failed += Math.max(1, n);
      onLog(`✕ Definition unavailable on target: ${def.type} — ${n || "its"} entries skipped`);
      continue;
    }

    // field key → type, so reference fields can be remapped to target gids
    const fieldType = new Map(
      (def.fieldDefinitions || []).map((fd) => [fd.key, fd.type.name]),
    );
    // the fields this store's definition has: a field it lacks (left out
    // when the definition was made, or a definition already here that differs)
    // would make Shopify refuse the whole entry, so it is dropped instead
    let targetKeys = null;
    try {
      const td = await gql(target, Q_TARGET_DEF_FIELDS, { id: targetDefId });
      const list = td?.metaobjectDefinition?.fieldDefinitions;
      if (Array.isArray(list)) targetKeys = new Set(list.map((f) => f.key));
    } catch {
      targetKeys = null; // unknown: send every field, as before
    }
    const droppedKeys = new Set();

    const objs = await fetchAll(source, Q_METAOBJECTS_BY_TYPE, "metaobjects", {
      type: def.type,
    });
    let created = 0;
    let existed = 0;
    for (const o of objs) {
      // In sync, running out of quota only withholds creates: entries already
      // on this store are still kept up to date (updates are free in sync).
      if (ctx.stopOnQuota()) {
        onLog("Quota reached — stopping metaobjects.");
        return;
      }
      if (!(await ctx.next(`${def.type}/${o.handle}`, `${def.type}/${o.handle}`))) continue;
      const fields = [];
      // reference fields whose item isn't on this store yet
      const pendingKeys = [];
      for (const f of o.fields) {
        if (f.value == null) continue;
        if (targetKeys && !targetKeys.has(f.key)) {
          if (!droppedKeys.has(f.key)) {
            droppedKeys.add(f.key);
            onLog(`  ⚠ ${def.type}.${f.key} isn't a field on this store's definition — that field is left out of its entries`);
          }
          continue;
        }
        const type = fieldType.get(f.key) || "";
        if (REFERENCE_TYPE_RE.test(type)) {
          const { value, unresolved } = await remapReferenceValue(ctx, type, f.value);
          if (value) fields.push({ key: f.key, value });
          if (!value || unresolved) {
            pendingKeys.push(f.key);
            notePendingReference(ctx, {
              kind: "metaobject",
              metaobjectType: def.type,
              handle: o.handle,
              label: `${def.type}/${o.handle}`,
              key: f.key,
              type,
              value: f.value,
            });
          }
        } else if (!hasCrossStoreGid(f.value)) {
          fields.push({ key: f.key, value: f.value });
        }
      }
      const label = `${def.type}/${o.handle}`;
      // Sync keeps entries that are already here up to date.
      const updateExisting = async () => {
        const up = await gql(target, M_METAOBJECT_UPSERT, {
          handle: { type: def.type, handle: o.handle },
          metaobject: { fields },
        });
        const uerrs = up?.metaobjectUpsert?.userErrors;
        if (uerrs?.length) {
          counters.failed++;
          onLog(`✕ Update failed: ${label} — ${errText(uerrs)}`);
        } else {
          counters.updated++;
          existed++;
        }
      };
      try {
        if (!hasQuota()) {
          // sync with no creates left: only an entry already here is written
          // (the upsert would create a missing one)
          const here = await gql(target, Q_TARGET_METAOBJECT_BY_HANDLE, {
            handle: { type: def.type, handle: o.handle },
          });
          if (here?.metaobjectByHandle?.id) await updateExisting();
          else ctx.notCreated(label);
          await sleep(160);
          continue;
        }
        const metaobject = { type: def.type, handle: o.handle, fields };
        // active / draft, as on the source (else every entry lands as draft
        // and disappears from the storefront)
        const caps = metaobjectEntryCapabilities(o, def);
        let data = await gql(target, M_METAOBJECT_CREATE, {
          metaobject: caps ? { ...metaobject, capabilities: caps } : metaobject,
        });
        let errs = data?.metaobjectCreate?.userErrors;
        if (caps && errs?.length && /capabilit|publishable|online ?store/i.test(errText(errs))) {
          data = await gql(target, M_METAOBJECT_CREATE, { metaobject });
          errs = data?.metaobjectCreate?.userErrors;
        }
        if (errs?.length) {
          if (/taken|exists|in use/i.test(errText(errs)) && ctx.mode === "sync") {
            await updateExisting();
          } else if (/taken|exists|in use/i.test(errText(errs))) {
            counters.skipped++;
            existed++;
          } else if (pendingKeys.length) {
            // e.g. a required reference field whose item a later step copies:
            // created by the late reference pass, once that item is here
            ctx._deferredMetaobjects ??= new Map();
            ctx._deferredMetaobjects.set(label, { type: def.type, handle: o.handle, fields, caps, label });
            onLog(`  ⏳ ${label}: points at items not on this store yet — created after the other steps (${errText(errs).slice(0, 80)})`);
          } else {
            counters.failed++;
            onLog(`✕ ${def.type}/${o.handle} — ${errText(errs)}`);
          }
        } else {
          counters.created++;
          created++;
          consume(data?.metaobjectCreate?.metaobject?.id);
        }
      } catch (err) {
        counters.failed++;
        onLog(
          `✕ ${def.type}/${o.handle} — ${String(err.message).slice(0, 100)}`,
        );
      }
      await sleep(160);
    }
    if (objs.length) {
      onLog(`  ${def.type}: ${created} created · ${existed} already there${ctx.mode === "sync" ? " (kept up to date)" : ""}`);
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  METAFIELD DEFINITIONS — copies definitions so migrated metafield VALUES show
//  up in the target admin (and validate) instead of being invisible orphans.
//  Covers every owner type this app migrates data for, not just products.
// ═════════════════════════════════════════════════════════════════════════════
const Q_METAFIELD_DEFS = `#graphql
  query MFDefs($ownerType: MetafieldOwnerType!, $cursor: String) {
    metafieldDefinitions(first: 50, ownerType: $ownerType, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id name namespace key description pinnedPosition
        type { name }
        validations { name value }
        access { storefront customerAccount }
        capabilities {
          adminFilterable { enabled }
          smartCollectionCondition { enabled }
          uniqueValues { enabled }
        }
      } }
    }
  }`;

// owner types worth copying — one per resource kind the migrator handles
const METAFIELD_OWNER_TYPES = [
  "PRODUCT",
  "PRODUCTVARIANT",
  "COLLECTION",
  "PAGE",
  "ARTICLE",
  "BLOG",
  "CUSTOMER",
  "ORDER",
  "DRAFTORDER",
  "SHOP",
  "LOCATION",
  "MARKET",
  "COMPANY",
  "COMPANY_LOCATION",
  "SELLING_PLAN",
  "MEDIA_IMAGE",
  "DISCOUNT",
  "GIFT_CARD_TRANSACTION",
  "TRANSFER",
  // definitions used by Shopify Functions settings
  "CARTTRANSFORM",
  "DELIVERY_CUSTOMIZATION",
  "PAYMENT_CUSTOMIZATION",
  "VALIDATION",
  "FULFILLMENT_CONSTRAINT_RULE",
  "ORDER_ROUTING_LOCATION_RULE",
];

// Owner types a store may simply not have (B2B without Plus, no Functions):
// an unreadable one is a note, not a failure.
const OPTIONAL_OWNER_TYPES = new Set([
  "COMPANY",
  "COMPANY_LOCATION",
  "SELLING_PLAN",
  "GIFT_CARD_TRANSACTION",
  "TRANSFER",
  "CARTTRANSFORM",
  "DELIVERY_CUSTOMIZATION",
  "PAYMENT_CUSTOMIZATION",
  "VALIDATION",
  "FULFILLMENT_CONSTRAINT_RULE",
  "ORDER_ROUTING_LOCATION_RULE",
]);

const Q_SHOP_METAFIELDS = `#graphql
  query ShopMetafields($cursor: String) {
    shop {
      id
      metafields(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { namespace key type value } }
      }
    }
  }`;

const M_SHOP_METAFIELDS_SET = `#graphql
  mutation ShopMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id namespace key }
      userErrors { field message }
    }
  }`;

async function readShopMetafields(admin) {
  let cursor = null;
  let id = null;
  const edges = [];
  do {
    const d = await gql(admin, Q_SHOP_METAFIELDS, { cursor });
    id = d?.shop?.id;
    const conn = d?.shop?.metafields;
    edges.push(...(conn?.edges || []));
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return { id, edges };
}

// Store-wide metafields (shop.metafields) — values, not just definitions.
// Migrate fills keys this store doesn't have; sync replaces them.
async function migrateShopMetafields(ctx) {
  const { source, target, onLog, counters } = ctx;
  let src;
  let tgt;
  try {
    src = await readShopMetafields(source);
    tgt = await readShopMetafields(target);
  } catch (err) {
    onLog(`✕ Store metafields — ${String(err.message).slice(0, 100)}`);
    return;
  }
  const have = new Map(tgt.edges.map((e) => [`${e.node.namespace}.${e.node.key}`, e.node.value]));
  // keys this store didn't have, so the late reference pass may fill them
  ctx._shopKeysNew = new Set(src.edges.map((e) => `${e.node.namespace}.${e.node.key}`).filter((k) => !have.has(k)));
  ctx._shopKeysWritten = new Set();
  // the source shop is the owner, so a reference to something a later step
  // copies (a collection, file, metaobject) is linked by the late pass
  const all = await metafieldsInput(ctx, {
    id: src.id,
    title: "Store metafields",
    metafields: { edges: src.edges.filter((e) => !isReservedNamespace(e.node.namespace)) },
  });
  let todo = [];
  let newKeys = 0;
  for (const m of all) {
    const k = `${m.namespace}.${m.key}`;
    if (have.has(k) && (ctx.mode !== "sync" || have.get(k) === m.value)) {
      counters.skipped++;
      continue;
    }
    // quota is consumed once a batch is written, so count the creates queued
    if (!have.has(k) && !(ctx.canCreate() && ctx.quotaLeft("metafields") > newKeys)) {
      ctx.notCreated(`store metafield ${k}`);
      continue;
    }
    if (ctx.dryRun) continue;
    if (!have.has(k)) newKeys++;
    todo.push({ ...m, ownerId: tgt.id, existed: have.has(k) });
  }
  if (!todo.length) {
    if (src.edges.length) onLog(`Store metafields: nothing new to copy (${src.edges.length} on the source).`);
    return;
  }
  // keep the values a sync overwrites (store metafields that were already set)
  const overwritten = todo.filter((m) => m.existed);
  if (ctx.backup && overwritten.length) {
    const kept = await ctx.backup.raw(
      "shopMetafields",
      tgt.id,
      "store metafields",
      { metafields: metafieldBefore(overwritten, tgt.edges.map((e) => e.node)) },
    );
    if (!kept) todo = todo.filter((m) => !m.existed); // new keys overwrite nothing
  }
  for (let i = 0; i < todo.length; i += 25) {
    const batch = todo.slice(i, i + 25);
    try {
      // all-or-nothing per call: only the entries Shopify names are left out
      const res = await metafieldsSetDroppingBad(ctx, M_SHOP_METAFIELDS_SET, batch, ({ existed, ...m }) => (void existed, m));
      for (const f of res.failed) {
        counters.failed++;
        onLog(`✕ Store metafield ${f.m.namespace}.${f.m.key} — ${f.message}`);
      }
      for (const { m, id } of res.written) {
        if (m.existed) counters.updated++;
        else {
          counters.created++;
          ctx._shopKeysWritten.add(`${m.namespace}.${m.key}`);
          // recorded with its owner + key so Undo can delete it
          ctx.consume(id ? metafieldUndoGid(id, tgt.id, m.namespace, m.key) : null);
        }
      }
      if (res.written.length) onLog(`✓ Store metafields: ${res.written.map(({ m }) => `${m.namespace}.${m.key}`).join(", ")}`);
    } catch (err) {
      counters.failed += batch.length;
      onLog(`✕ Store metafields — ${String(err.message).slice(0, 100)}`);
    }
  }
}

const M_METAFIELD_DEF_CREATE = `#graphql
  mutation MFDefCreate($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id key }
      userErrors { field message }
    }
  }`;

// Standard definitions (reviews.rating, facts.birth_date, …) can't be made with
// metafieldDefinitionCreate — Shopify answers "reserved for standard
// definitions". They are switched on from Shopify's template instead.
const M_STANDARD_DEF_ENABLE = `#graphql
  mutation StdDefEnable($ownerType: MetafieldOwnerType!, $namespace: String!, $key: String!, $pin: Boolean) {
    standardMetafieldDefinitionEnable(ownerType: $ownerType, namespace: $namespace, key: $key, pin: $pin) {
      createdDefinition { id key }
      userErrors { field message }
    }
  }`;

function isStandardDefinitionError(text) {
  return /reserved for standard definitions/i.test(String(text || ""));
}

async function migrateMetafields(ctx) {
  const { source, target, onLog, counters, hasQuota, consume } = ctx;

  // In sync, running out of quota only stops new definitions: the store
  // metafields below still update the values already here (free in sync).
  const quotaOut = () => {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping metafields.");
      return "stop";
    }
    onLog("Quota reached — no more definitions are created; store metafields already here are still kept up to date.");
    return "skip";
  };
  owners: for (const ownerType of METAFIELD_OWNER_TYPES) {
    if (!hasQuota()) {
      if (quotaOut() === "stop") return;
      break owners;
    }

    let defs = [];
    try {
      defs = await fetchAll(source, Q_METAFIELD_DEFS, "metafieldDefinitions", {
        ownerType,
      });
    } catch (err) {
      if (err.stopped) throw err;
      // one unreadable owner type (missing scope, etc.) must not kill the rest
      if (OPTIONAL_OWNER_TYPES.has(ownerType)) {
        onLog(`↪︎ ${ownerType} definitions not available on the source store — skipped`);
      } else {
        onLog(`✕ ${ownerType} definitions — ${String(err.message).slice(0, 100)}`);
      }
      continue;
    }

    // app-reserved namespaces can't be recreated, and reserved SEO keys already
    // have definitions on every store — attempting either is a guaranteed error
    const copyable = defs.filter((d) => !isReservedNamespace(d.namespace));
    if (!copyable.length) continue;
    onLog(`${copyable.length} ${ownerType} definition(s)…`);

    for (const d of copyable) {
      if (!hasQuota()) {
        if (quotaOut() === "stop") return;
        break owners;
      }
      if (!(await ctx.next(d.id, `${ownerType} ${d.namespace}.${d.key}`))) continue;
      const validations = await remapValidations(ctx, d.validations);
      if (validations === null) {
        counters.failed++;
        onLog(
          `✕ ${ownerType} ${d.namespace}.${d.key} — its metaobject type couldn't be created on this store`,
        );
        continue;
      }
      try {
        const definition = {
          name: d.name,
          namespace: d.namespace,
          key: d.key,
          type: d.type.name,
          description: d.description || "",
          ownerType,
          // Carry the source's pinned state. Unpinned definitions still hold
          // their values, but Shopify's product/article page only renders
          // PINNED ones — an unpinned copy reads as "No metafields pinned"
          // even though the data is there under "View all".
          pin: d.pinnedPosition != null,
          validations,
        };
        // storefront access, filterable, smart-collection condition, unique
        const extras = metafieldDefinitionExtras(d);
        let data = await gql(target, M_METAFIELD_DEF_CREATE, {
          definition: { ...definition, ...extras },
        });
        let errs = data?.metafieldDefinitionCreate?.userErrors;
        // e.g. the store's filterable-definition limit: keep the definition
        if (
          errs?.length &&
          Object.keys(extras).length &&
          !isStandardDefinitionError(errText(errs)) &&
          !/taken|exists|in use|already enabled/i.test(errText(errs))
        ) {
          onLog(`  ⚠ ${ownerType} ${d.namespace}.${d.key}: settings not copied — ${errText(errs)}`);
          data = await gql(target, M_METAFIELD_DEF_CREATE, { definition });
          errs = data?.metafieldDefinitionCreate?.userErrors;
        }
        let createdDefId = data?.metafieldDefinitionCreate?.createdDefinition?.id || null;
        let viaStandard = false;
        if (errs?.length && isStandardDefinitionError(errText(errs))) {
          const std = await gql(target, M_STANDARD_DEF_ENABLE, {
            ownerType,
            namespace: d.namespace,
            key: d.key,
            pin: d.pinnedPosition != null,
          });
          errs = std?.standardMetafieldDefinitionEnable?.userErrors;
          createdDefId = std?.standardMetafieldDefinitionEnable?.createdDefinition?.id || null;
          viaStandard = true;
        }
        if (errs?.length && /taken|exists|in use|already enabled/i.test(errText(errs))) {
          counters.skipped++;
          onLog(`↪︎ Exists: ${ownerType} ${d.namespace}.${d.key}`);
        } else if (errs?.length) {
          counters.failed++;
          onLog(`✕ ${ownerType} ${d.namespace}.${d.key} — ${errText(errs)}`);
        } else {
          counters.created++;
          consume(createdDefId); // recorded for Undo
          onLog(
            `✓ Definition: ${ownerType} ${d.namespace}.${d.key}${viaStandard ? " (Shopify standard definition switched on)" : ""}`,
          );
        }
      } catch (err) {
        counters.failed++;
        onLog(
          `✕ ${ownerType} ${d.key} — ${String(err.message).slice(0, 100)}`,
        );
      }
      await sleep(140);
    }
  }
  await ctx.closeItem();
  await migrateShopMetafields(ctx);
}

// ═════════════════════════════════════════════════════════════════════════════
//  CUSTOMERS
//  NOTE: requires Shopify Protected Customer Data approval + read_customers /
//  write_customers scopes. Until approval is granted the source query throws and
//  the module is skipped (logged), but the code below runs once access is live.
// ═════════════════════════════════════════════════════════════════════════════
const Q_CUSTOMERS = `#graphql
  query Customers($cursor: String) {
    customers(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id firstName lastName email phone note tags locale taxExempt taxExemptions
        defaultEmailAddress { emailAddress marketingState marketingOptInLevel marketingUpdatedAt }
        defaultPhoneNumber { phoneNumber smsMarketingConsent { state optInLevel updatedAt } }
        addresses {
          address1 address2 city provinceCode countryCodeV2 zip phone
          firstName lastName company
        }
        defaultAddress { address1 city zip countryCodeV2 }
        metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key value type } } }
      } }
    }
  }`;

const Q_TARGET_CUSTOMER_BY_EMAIL = `#graphql
  query CustomerByEmail($q: String!) {
    customers(first: 1, query: $q) { edges { node { id } } }
  }`;

// this store's customer with exactly this email (a customers(query: "email:…")
// search also matches similar addresses) → id | null
const Q_CUSTOMER_ID_BY_EMAIL = `#graphql
  query CustomerIdByEmail($identifier: CustomerIdentifierInput!) {
    customerByIdentifier(identifier: $identifier) { id }
  }`;

async function targetCustomerIdByEmail(admin, email) {
  const mail = String(email || "").trim();
  if (!mail) return null;
  const d = await gql(admin, Q_CUSTOMER_ID_BY_EMAIL, { identifier: { emailAddress: mail } });
  return d?.customerByIdentifier?.id || null;
}

const Q_TARGET_CUSTOMER_STATE_BY_EMAIL = `#graphql
  query TargetCustomerStateByEmail($identifier: CustomerIdentifierInput!) {
    customerByIdentifier(identifier: $identifier) {
      id
      defaultEmailAddress { marketingState }
      defaultPhoneNumber { smsMarketingConsent { state } }
      addresses { address1 city zip countryCodeV2 }
    }
  }`;

// a target customer with the consent a sync may need to turn off
const Q_TARGET_CUSTOMER_STATE = `#graphql
  query TargetCustomerState($q: String!) {
    customers(first: 1, query: $q) { edges { node {
      id
      defaultEmailAddress { marketingState }
      defaultPhoneNumber { smsMarketingConsent { state } }
      addresses { address1 city zip countryCodeV2 }
    } } }
  }`;

const M_CUSTOMER_UPDATE = `#graphql
  mutation CustomerUpdate($input: CustomerInput!) {
    customerUpdate(input: $input) {
      customer { id }
      userErrors { field message }
    }
  }`;

const M_TAGS_ADD = `#graphql
  mutation TagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors { field message }
    }
  }`;

const M_EMAIL_CONSENT = `#graphql
  mutation EmailConsent($input: CustomerEmailMarketingConsentUpdateInput!) {
    customerEmailMarketingConsentUpdate(input: $input) {
      userErrors { field message }
    }
  }`;

const M_SMS_CONSENT = `#graphql
  mutation SmsConsent($input: CustomerSmsMarketingConsentUpdateInput!) {
    customerSmsMarketingConsentUpdate(input: $input) {
      userErrors { field message }
    }
  }`;

const M_CUSTOMER_CREATE = `#graphql
  mutation CustomerCreate($input: CustomerInput!) {
    customerCreate(input: $input) {
      customer { id }
      userErrors { field message }
    }
  }`;

// map a source address to a MailingAddressInput
function mapAddress(a) {
  if (!a) return null;
  return {
    address1: a.address1 || undefined,
    address2: a.address2 || undefined,
    city: a.city || undefined,
    provinceCode: a.provinceCode || undefined,
    countryCode: a.countryCodeV2 || undefined,
    zip: a.zip || undefined,
    phone: a.phone || undefined,
    firstName: a.firstName || undefined,
    lastName: a.lastName || undefined,
    company: a.company || undefined,
  };
}

const M_CUSTOMER_ADDRESS_CREATE = `#graphql
  mutation CustomerAddressCreate($customerId: ID!, $address: MailingAddressInput!, $setAsDefault: Boolean) {
    customerAddressCreate(customerId: $customerId, address: $address, setAsDefault: $setAsDefault) {
      address { id }
      userErrors { field message }
    }
  }`;

// Adds the source customer's addresses this customer doesn't have yet
// (lib/address-diff.js), one customerAddressCreate each. The source's default
// address becomes the default when the customer had no address before.
// `have`: the target customer's addresses; null when unknown (nothing is
// added then, so a sync can't pile up duplicates).
async function addCustomerAddresses(ctx, c, customerId, have) {
  if (!have) return;
  const all = (c.addresses || []).map(mapAddress).filter(Boolean);
  const todo = missingAddresses(all, have.map(mapAddress).filter(Boolean));
  if (!todo.length) return;
  const def = have.length ? -1 : defaultAddressIndex(todo, mapAddress(c.defaultAddress));
  let added = 0;
  const problems = [];
  for (const [i, address] of todo.entries()) {
    try {
      const d = await gql(ctx.target, M_CUSTOMER_ADDRESS_CREATE, { customerId, address, setAsDefault: i === def });
      const e = d?.customerAddressCreate?.userErrors;
      if (e?.length) problems.push(errText(e));
      else added++;
    } catch (err) {
      problems.push(String(err.message).slice(0, 100));
    }
  }
  if (added) ctx.onLog(`  + ${added} address(es) added to ${customerRef(c)}`);
  if (problems.length) ctx.onLog(`  ⚠ ${problems.length} address(es) not added to ${customerRef(c)} — ${problems[0]}`);
}

async function migrateCustomers(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const customers = eachItem(source, Q_CUSTOMERS, "customers", {}, (n) =>
    onLog(`Read ${n} customers from the source store…`),
  );

  for await (const c of customers) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping customers.");
      break;
    }
    if (!(await ctx.next(c.id, customerRef(c)))) continue;
    // duplicate detection: the zss-customer tag every copy carries, then email
    const tag = sourceTag("zss-customer", c.id);
    let existing = null;
    try {
      const byTag = await gql(target, Q_TARGET_CUSTOMER_STATE, { q: `tag:${qv(tag)}` });
      existing = byTag?.customers?.edges?.[0]?.node || null;
      if (!existing && c.email) {
        // the exact email, not a search that also matches similar addresses
        const byMail = await gql(target, Q_TARGET_CUSTOMER_STATE_BY_EMAIL, { identifier: { emailAddress: String(c.email).trim() } });
        existing = byMail?.customerByIdentifier || null;
      }
      // Without an email or phone Shopify refuses no second copy, and the tag
      // search can be minutes behind a run that has only just ended.
      if (!existing && !c.email && !c.phone && !ctx.dryRun && (await recentCreatedTags(ctx, "Customer")).has(tag)) {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${customerRef(c)}`);
        continue;
      }
    } catch (err) {
      // unknown whether this customer is here: a create could duplicate one
      // (no email/phone), and a sync would skip one it should update
      counters.failed++;
      onLog(`✕ ${customerRef(c)} — couldn't check whether this customer is already here — ${String(err.message).slice(0, 100)}`);
      await sleep(200);
      continue;
    }
    let mf = [];
    try {
      mf = await metafieldsInput(ctx, c);
    } catch {
      mf = [];
    }
    if (existing) {
      if (ctx.mode !== "sync" && ctx.inDoubt() && ctx._createdSet.has(existing.id)) {
        await addCustomerAddresses(ctx, c, existing.id, existing.addresses || null);
        ctx.countAsCreated(customerRef(c));
        continue;
      }
      if (ctx.mode !== "sync") {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${customerRef(c)}`);
        continue;
      }
      await syncCustomer(ctx, c, existing, mf, tag);
      await sleep(200);
      continue;
    }

    if (!ctx.canCreate()) {
      ctx.notCreated(customerRef(c));
      continue;
    }
    // CustomerInput has no `addresses` (2026-10): the customer is created
    // first, then each address is added with customerAddressCreate
    const input = customerCreateFields(c, mf, tag);

    try {
      // a metafield this store won't take must not cost the customer
      const { data, errs } = await sendDroppingBadMetafields(ctx, customerRef(c), input, async (inp) => {
        const d = await gql(target, M_CUSTOMER_CREATE, { input: inp });
        return { data: d, errs: d?.customerCreate?.userErrors };
      });
      if (errs?.length) {
        // "already taken" means it is already here; anything else is a failure
        const taken = isAlreadyTaken(errs);
        counters[taken ? "skipped" : "failed"]++;
        onLog(`${taken ? "↪︎ Skipped" : "✕ Failed"}: ${customerRef(c)} — ${errText(errs)}`);
      } else {
        const customerId = data?.customerCreate?.customer?.id;
        counters.created++;
        consume(customerId);
        onLog(`✓ Customer: ${customerRef(c)}`);
        if (customerId) await addCustomerAddresses(ctx, c, customerId, []);
      }
    } catch (err) {
      counters.failed++;
      onLog(
        `✕ Customer error: ${customerRef(c)} — ${String(err.message).slice(0, 120)}`,
      );
    }
    await sleep(200);
  }
}

// Sync mode, customer already here: names, note, language, tax exemptions and
// metafields are updated; tags are added (never removed); an unsubscribe on
// the source is carried over, a subscribe never is (lib/customer-input.js).
async function syncCustomer(ctx, c, existing, mf, tag) {
  const { target, onLog, counters } = ctx;
  try {
    const { errs } = await sendDroppingBadMetafields(ctx, customerRef(c), customerUpdateFields(c, existing.id, mf), async (input) => {
      const d = await gql(target, M_CUSTOMER_UPDATE, { input });
      return { data: d, errs: d?.customerUpdate?.userErrors };
    });
    if (errs?.length) {
      counters.failed++;
      onLog(`✕ Update failed: ${customerRef(c)} — ${errText(errs)}`);
      return;
    }
    // addresses the source has and this customer lacks (never removes any)
    await addCustomerAddresses(ctx, c, existing.id, existing.addresses || null);
    const tags = [...(c.tags || []), tag];
    const t = await gql(target, M_TAGS_ADD, { id: existing.id, tags });
    if (t?.tagsAdd?.userErrors?.length) {
      onLog(`  ⚠ Tags not added to ${customerRef(c)} — ${errText(t.tagsAdd.userErrors)}`);
    }
    const out = consentOptOuts(c, existing);
    if (out.email) {
      const r = await gql(target, M_EMAIL_CONSENT, {
        input: { customerId: existing.id, emailMarketingConsent: out.email },
      });
      const e = r?.customerEmailMarketingConsentUpdate?.userErrors;
      onLog(e?.length ? `  ⚠ Email unsubscribe not copied for ${customerRef(c)} — ${errText(e)}` : `  ↻ Unsubscribed from email, as on the source store`);
    }
    if (out.sms) {
      const r = await gql(target, M_SMS_CONSENT, {
        input: { customerId: existing.id, smsMarketingConsent: out.sms },
      });
      const e = r?.customerSmsMarketingConsentUpdate?.userErrors;
      onLog(e?.length ? `  ⚠ SMS unsubscribe not copied for ${customerRef(c)} — ${errText(e)}` : `  ↻ Unsubscribed from SMS, as on the source store`);
    }
    counters.updated++;
    onLog(`↻ Updated: ${customerRef(c)}`);
  } catch (err) {
    counters.failed++;
    onLog(`✕ Update error: ${customerRef(c)} — ${String(err.message).slice(0, 120)}`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  ORDERS
//  NOTE: requires Protected Customer Data approval + read_orders / write_orders.
//  The app holds read_all_orders (approved by Shopify), so the whole order
//  history is read, oldest first, once the source store has accepted the
//  updated permissions; until then Shopify returns the last 60 days only and
//  the log says so. Recreates orders with their original date, line items
//  (linked to this store's variant when the SKU or product handle matches),
//  taxes, shipping, discount, customer, addresses, note, tags and financial
//  status (app/lib/order-input.js). Every copy is created fulfilled (or
//  restocked) so no fulfilment app ships it again; cancelled orders are closed
//  and tagged. Inventory is bypassed and no emails are sent.
// ═════════════════════════════════════════════════════════════════════════════
const ORDER_MONEY = `shopMoney { amount currencyCode }`;
const ORDER_TAX_FIELDS = `title rate channelLiable priceSet { ${ORDER_MONEY} }`;
const ORDER_LINE_FIELDS = `
  id title quantity currentQuantity sku variantTitle vendor requiresShipping taxable
  originalUnitPriceSet { ${ORDER_MONEY} }
  customAttributes { key value }
  taxLines { ${ORDER_TAX_FIELDS} }
  discountAllocations { allocatedAmountSet { ${ORDER_MONEY} } }
  variant { title product { handle } }`;
// a B2B order / draft: matched to this store's company by name
const PURCHASING_ENTITY = `purchasingEntity {
  __typename
  ... on PurchasingCompany {
    company { name }
    location { name }
    contact { customer { defaultEmailAddress { emailAddress } } }
  }
}`;
const Q_ORDERS = `#graphql
  query Orders($cursor: String) {
    orders(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id name email phone poNumber note tags currencyCode displayFinancialStatus processedAt
        displayFulfillmentStatus closedAt cancelledAt cancelReason taxesIncluded
        sourceIdentifier discountCodes
        customer { id defaultEmailAddress { emailAddress } }
        ${PURCHASING_ENTITY}
        transactions(first: 20) {
          kind status gateway formattedGateway processedAt
          amountSet { ${ORDER_MONEY} }
        }
        customAttributes { key value }
        taxLines { ${ORDER_TAX_FIELDS} }
        shippingLines(first: 5) { edges { node {
          title code source
          discountedPriceSet { ${ORDER_MONEY} }
          taxLines { ${ORDER_TAX_FIELDS} }
        } } }
        lineItems(first: 50) {
          pageInfo { hasNextPage endCursor }
          edges { node { ${ORDER_LINE_FIELDS} } }
        }
        shippingAddress {
          address1 address2 city provinceCode countryCodeV2 zip phone
          firstName lastName company
        }
        billingAddress {
          address1 address2 city provinceCode countryCodeV2 zip phone
          firstName lastName company
        }
      } }
    }
  }`;

const Q_ORDER_MORE_LINES = `#graphql
  query OrderMoreLines($id: ID!, $cursor: String) {
    order(id: $id) {
      lineItems(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${ORDER_LINE_FIELDS} } }
      }
    }
  }`;

// An order's refunded units per line (read only for orders with a refund):
// those units stay on the copy next to its copied REFUND transactions.
const Q_ORDER_REFUNDS = `#graphql
  query OrderRefunds($id: ID!) {
    order(id: $id) {
      refunds(first: 50) {
        refundLineItems(first: 100) { nodes { quantity lineItem { id } } }
      }
    }
  }`;

const Q_APP_SCOPES = `#graphql
  query AppScopes { currentAppInstallation { accessScopes { handle } } }`;

const Q_TARGET_ORDER_BY_NAME = `#graphql
  query OrderByName($q: String!) {
    orders(first: 10, query: $q) { edges { node { id name email tags processedAt } } }
  }`;

// The target numbers its own orders, so a source "#1001" says nothing about
// the target's "#1001" — matching on name skipped real orders and missed
// copies. Each copied order carries its source id as a tag instead.
function sourceTag(prefix, gid) {
  return `${prefix}-${String(gid).split("/").pop()}`;
}

// Tags (source ids) of the orders / drafts StoreSync created on this store in
// the last day, read by id (no search index), once per run and kind. The
// search above can lag behind a fresh order by minutes, so a run straight
// after another could otherwise copy the same source order twice.
const RECENT_CREATED_MS = 24 * 60 * 60 * 1000;
const Q_CREATED_TAGS = `#graphql
  query CreatedTags($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order { id tags }
      ... on DraftOrder { id tags }
      ... on Customer { id tags }
    }
  }`;
// Kept for the run only once every read worked (lib/paging.js loadOnce): a
// partly read list would let a recent copy through as "not copied". A failed
// read is tried once more by the next order; an error means "couldn't check".
async function recentCreatedTags(ctx, type) {
  ctx._recentTags ??= new Map();
  ctx._recentTagFails ??= new Map();
  return loadOnce(ctx._recentTags, ctx._recentTagFails, type, async () => {
    const tags = new Set();
    const gids = (await ctx.recentCreatedItems?.(type, RECENT_CREATED_MS)) || [];
    for (const ids of chunk(gids, 250)) {
      const d = await gql(ctx.target, Q_CREATED_TAGS, { ids });
      for (const n of d?.nodes || []) for (const t of n?.tags || []) tags.add(t);
    }
    return tags;
  });
}

// Is this source order itself a StoreSync copy of one this store has? Copying
// A → B and later B → A would otherwise bring A's own sales back as new ones,
// one more each time. Its tags name the orders it was copied from; order ids
// are unique across stores. → true | false; throws when it can't be known.
const Q_ORIGINALS_HERE = `#graphql
  query OriginalsHere($ids: [ID!]!) {
    nodes(ids: $ids) { id }
  }`;
async function originalIsHere(ctx, o, tagPrefix) {
  const re = new RegExp(`^${tagPrefix}-(\\d+)$`);
  const type = tagPrefix === "zss-draft" ? "DraftOrder" : "Order";
  const ids = (o.tags || []).map((t) => re.exec(t)?.[1]).filter(Boolean).map((n) => `gid://shopify/${type}/${n}`);
  if (!ids.length) return false;
  const d = await gql(ctx.target, Q_ORIGINALS_HERE, { ids });
  if ((d?.nodes || []).some((n) => n?.id)) return true;
  // Without read_all_orders Shopify hides this store's orders older than 60
  // days, so "not found" proves nothing for an old one.
  if (type === "Order" && o.processedAt && Date.now() - new Date(o.processedAt).getTime() > 55 * 864e5) {
    ctx._targetAllOrders ??= ((await gql(ctx.target, Q_APP_SCOPES))?.currentAppInstallation?.accessScopes || []).some(
      (x) => x.handle === "read_all_orders",
    );
    if (!ctx._targetAllOrders) {
      throw new Error("it is a copy of an older order, and this store hasn't approved reading its full order history yet. Open ZS Store Sync & Backup here, approve, then run Orders again");
    }
  }
  return false;
}

async function alreadyCopied(ctx, o, { tagPrefix, query, root }) {
  if (await originalIsHere(ctx, o, tagPrefix)) return true;
  const tag = sourceTag(tagPrefix, o.id);
  // made by this run, or by a recent one the search doesn't show yet
  ctx._copiedTags ??= new Set();
  if (ctx._copiedTags.has(tag)) return true;
  const type = tagPrefix === "zss-draft" ? "DraftOrder" : "Order";
  if ((await recentCreatedTags(ctx, type)).has(tag)) return true;
  const r = await gql(ctx.target, query, { q: `tag:${qv(tag)}` });
  if ((r?.[root]?.edges || []).some((e) => (e.node.tags || []).includes(tag))) return true;
  // Copies made before tagging existed carry no zss marker at all. Only such
  // an unmarked order can be one: a marked one is the copy of a DIFFERENT
  // source order (this store numbers its own, so source #1009 and the copy of
  // source #1005 can both be "#1009"). An order must also have the same date.
  if (!o.name || !o.email) return false;
  // the search may ignore the name filter (draft orders have none) and return
  // any order: only one with exactly this name counts
  const legacy = await gql(ctx.target, query, { q: `name:${qv(o.name)}` });
  const hit = (legacy?.[root]?.edges || []).map((e) => e.node).find((n) => n?.name === o.name);
  if (!hit || hit.email?.toLowerCase() !== o.email.toLowerCase()) return false;
  if ((hit.tags || []).some((t) => String(t).startsWith(`${tagPrefix}-`))) return false;
  // drafts have no date that survives the copy: their lines must match
  if (tagPrefix === "zss-draft") return sameDraftLines(o.lineItems, hit.lineItems);
  if (o.processedAt && hit.processedAt) {
    return String(o.processedAt).slice(0, 16) === String(hit.processedAt).slice(0, 16);
  }
  return true;
}

const M_ORDER_CREATE = `#graphql
  mutation OrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      order { id name }
      userErrors { field message }
    }
  }`;

const Q_TARGET_PRODUCT_VARIANT_TITLES = `#graphql
  query OrderProductVariants($identifier: ProductIdentifierInput!) {
    productByIdentifier(identifier: $identifier) {
      variants(first: 100) { edges { node { id title } } }
    }
  }`;

const Q_TARGET_CUSTOMER_BY_EMAIL_ID = `#graphql
  query OrderCustomerByEmail($identifier: CustomerIdentifierInput!) {
    customerByIdentifier(identifier: $identifier) { id }
  }`;

// This store's variant for a source order/draft line: the exact SKU first,
// then the same product handle + variant title. Cached for the run. → id|null
async function targetVariantForLine(ctx, li) {
  const sku = li.sku?.trim();
  const handle = li.variant?.product?.handle;
  const key = `${sku || ""}|${handle || ""}|${li.variant?.title || ""}`;
  ctx._lineVariants ??= new Map();
  if (ctx._lineVariants.has(key)) return ctx._lineVariants.get(key);
  let id = null;
  try {
    if (sku) {
      id = (await targetVariantsWithSku(ctx, sku))[0] || null;
    }
    if (!id && handle) {
      const d = await gql(ctx.target, Q_TARGET_PRODUCT_VARIANT_TITLES, { identifier: { handle } });
      const vs = (d?.productByIdentifier?.variants?.edges || []).map((e) => e.node);
      id = (vs.find((v) => v.title === li.variant?.title) || (vs.length === 1 ? vs[0] : null))?.id || null;
    }
  } catch {
    id = null; // an unlinked line is still copied, as a custom item
  }
  ctx._lineVariants.set(key, id);
  return id;
}

// This store's copy of a source customer: the zss-customer tag the customers
// step puts on every copy, else the same email. Cached for the run. → id|null
async function targetCustomerFor(ctx, sourceCustomer, email) {
  const sid = sourceCustomer?.id;
  const mail = (sourceCustomer?.defaultEmailAddress?.emailAddress || email || "").trim();
  if (!sid && !mail) return null;
  const key = sid || mail.toLowerCase();
  ctx._orderCustomers ??= new Map();
  if (ctx._orderCustomers.has(key)) return ctx._orderCustomers.get(key);
  let id = null;
  try {
    if (sid) {
      const d = await gql(ctx.target, Q_TARGET_CUSTOMER_BY_EMAIL, {
        q: `tag:${qv(sourceTag("zss-customer", sid))}`,
      });
      id = d?.customers?.edges?.[0]?.node?.id || null;
    }
    if (!id && mail) {
      const d = await gql(ctx.target, Q_TARGET_CUSTOMER_BY_EMAIL_ID, {
        identifier: { emailAddress: mail },
      });
      id = d?.customerByIdentifier?.id || null;
    }
  } catch {
    id = null; // the order keeps its email; Shopify links it by that
  }
  ctx._orderCustomers.set(key, id);
  return id;
}

const Q_TARGET_COMPANY_BY_NAME = `#graphql
  query OrderCompanyByName($q: String!) {
    companies(first: 5, query: $q) { edges { node {
      id name
      locations(first: 50) { edges { node { id name } } }
      contacts(first: 50) { edges { node { id customer { defaultEmailAddress { emailAddress } } } } }
    } } }
  }`;

// This store's company / location / contact for a B2B order or draft, by
// company name, location name and contact email (the B2B step copies them
// with the same names). Cached. → { companyId, companyLocationId, companyContactId } | null
async function targetPurchasingCompany(ctx, pe) {
  if (pe?.__typename !== "PurchasingCompany" || !pe.company?.name) return null;
  const email = pe.contact?.customer?.defaultEmailAddress?.emailAddress?.toLowerCase() || "";
  const key = `${pe.company.name}|${pe.location?.name || ""}|${email}`;
  ctx._orderCompanies ??= new Map();
  if (ctx._orderCompanies.has(key)) return ctx._orderCompanies.get(key);
  let out = null;
  try {
    const d = await gql(ctx.target, Q_TARGET_COMPANY_BY_NAME, { q: `name:${qv(pe.company.name)}` });
    const co = (d?.companies?.edges || []).map((e) => e.node).find((c) => c.name === pe.company.name);
    if (co) {
      const locs = (co.locations?.edges || []).map((e) => e.node);
      const loc = locs.find((l) => l.name === pe.location?.name) || (locs.length === 1 ? locs[0] : null);
      const contact = (co.contacts?.edges || [])
        .map((e) => e.node)
        .find((c) => email && c.customer?.defaultEmailAddress?.emailAddress?.toLowerCase() === email);
      if (loc) out = { companyId: co.id, companyLocationId: loc.id, companyContactId: contact?.id || null };
    }
  } catch {
    out = null;
  }
  ctx._orderCompanies.set(key, out);
  return out;
}

// Shopify answers a burst of order creates with "Too many attempts. Please
// try again later." as a userError (not a THROTTLED error), so gql() can't
// see it. Wait and try again, up to 4 times. → the payload's userErrors
const RETRYABLE_USER_ERROR = /too many attempts|try again later|throttl|rate limit/i;
async function createWithRetry(ctx, mutation, variables, root) {
  let data;
  for (let attempt = 1; attempt <= 4; attempt++) {
    data = await gql(ctx.target, mutation, variables);
    const errs = data?.[root]?.userErrors;
    if (!errs?.length || !RETRYABLE_USER_ERROR.test(errText(errs)) || attempt === 4) break;
    await sleep(5000 * attempt);
  }
  return data;
}

async function orderFulfillmentLocation(ctx) {
  if (ctx._orderLocation !== undefined) return ctx._orderLocation;
  try {
    const d = await gql(ctx.target, Q_LOCATIONS);
    ctx._orderLocation = d?.locations?.edges?.[0]?.node?.id || null;
  } catch {
    ctx._orderLocation = null;
  }
  return ctx._orderLocation;
}

// { source, target } shop currencies, read once per run. Amounts are always
// copied as the same numbers, so a difference has to be said out loud.
async function shopCurrencies(ctx) {
  if (ctx._currencies) return ctx._currencies;
  try {
    const [s, t] = await Promise.all([gql(ctx.source, Q_SHOP_UNITS), gql(ctx.target, Q_SHOP_UNITS)]);
    ctx._currencies = { source: s?.shop?.currencyCode || null, target: t?.shop?.currencyCode || null };
  } catch {
    ctx._currencies = { source: null, target: null };
  }
  return ctx._currencies;
}

async function currencyDiffers(ctx) {
  const c = await shopCurrencies(ctx);
  return c.source && c.target && c.source !== c.target ? c : null;
}

// Pages through a connection lazily, so a store with years of orders isn't
// loaded into memory before the first one is copied (and a run that reaches
// its quota stops reading).
// Every item of a connection, one page in memory at a time. The caller's loop
// checks the plan limit and Stop, so nothing past them is read.
async function* eachItem(admin, query, rootKey, variables, onPage) {
  let n = 0;
  for await (const page of pages(admin, query, rootKey, variables)) {
    n += page.length;
    onPage(n);
    yield* page;
  }
}

// How many items are looked at together for the images in their texts.
const AHEAD = 25;

async function* pages(admin, query, rootKey, variables = {}) {
  let cursor = null;
  do {
    const data = await gql(admin, query, { ...variables, cursor });
    const conn = data?.[rootKey];
    yield (conn?.edges || []).map((e) => e.node);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (cursor) await sleep(250);
  } while (cursor);
}

async function orderHistoryNotice(ctx) {
  try {
    const d = await gql(ctx.source, Q_APP_SCOPES);
    const scopes = new Set((d?.currentAppInstallation?.accessScopes || []).map((x) => x.handle));
    if (scopes.has("read_all_orders")) {
      ctx.onLog("Reading the full order history, oldest first.");
    } else {
      ctx.onLog(
        "⚠ The source store hasn't accepted ZS Store Sync & Backup's updated permissions yet, so Shopify only shows the last 60 days of its orders. Open ZS Store Sync & Backup on the source store once and approve, then run Orders again for the older ones.",
      );
    }
  } catch {
    /* the notice is a courtesy; the run goes on */
  }
}

async function migrateOrders(ctx) {
  const { source, onLog, counters, hasQuota, consume } = ctx;
  await orderHistoryNotice(ctx);
  const cur = await currencyDiffers(ctx);
  if (cur) {
    onLog(`⚠ Orders keep their original ${cur.source} amounts; this store sells in ${cur.target}, so their totals show in ${cur.source}.`);
  }
  onLog("Copied orders are created as fulfilled (no emails, stock untouched), so no fulfilment app ships them again.");
  let seen = 0;
  outer: for await (const page of pages(source, Q_ORDERS, "orders")) {
  seen += page.length;
  onLog(`Fetched ${seen} orders…`);
  for (const o of page) {
    if (!hasQuota()) {
      onLog("Quota reached — stopping orders.");
      break outer;
    }
    if (!(await ctx.next(o.id, o.name))) continue;
    if (o.lineItems?.pageInfo?.hasNextPage) {
      try {
        let cursor = o.lineItems.pageInfo.endCursor;
        while (cursor) {
          const d = await gql(source, Q_ORDER_MORE_LINES, { id: o.id, cursor });
          const li = d?.order?.lineItems;
          o.lineItems.edges.push(...(li?.edges || []));
          cursor = li?.pageInfo?.hasNextPage ? li.pageInfo.endCursor : null;
        }
      } catch (err) {
        counters.failed++;
        onLog(`✕ Couldn't read all line items of ${o.name} — ${String(err.message).slice(0, 100)}`);
        continue;
      }
    }
    try {
      const copied = await alreadyCopied(ctx, o, {
        tagPrefix: "zss-order",
        query: Q_TARGET_ORDER_BY_NAME,
        root: "orders",
      });
      if (copied) {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${o.name}`);
        continue;
      }
    } catch (err) {
      // Never create when we couldn't check: a re-run would add a duplicate
      // order, and orders have no unique key that would stop it.
      counters.failed++;
      onLog(`✕ Couldn't check whether ${o.name} was already copied — ${String(err.message).slice(0, 240)}`);
      continue;
    }

    const lines = (o.lineItems?.edges || []).map((e) => e.node);
    if (lines.length === 0) {
      counters.skipped++;
      onLog(`↪︎ Skipped (no line items): ${o.name}`);
      continue;
    }

    // units refunded on the source (read when a refund or a line with fewer
    // units than ordered shows; a cancelled order is copied as ordered)
    let refunded = new Map();
    if (needsRefundRead(o, lines)) {
      try {
        refunded = refundedQuantities((await gql(source, Q_ORDER_REFUNDS, { id: o.id }))?.order?.refunds);
      } catch (err) {
        // without them refunded units would be left off and paid − refunded
        // wouldn't match: don't copy this order half right
        counters.failed++;
        onLog(`✕ Couldn't read the refunds of ${o.name} — ${String(err.message).slice(0, 100)}`);
        continue;
      }
    }
    const variantIds = [];
    for (const li of lines) variantIds.push(await targetVariantForLine(ctx, li));
    const customerId = await targetCustomerFor(ctx, o.customer, o.email);
    const company = await targetPurchasingCompany(ctx, o.purchasingEntity);
    const { order, notes, financialStatus } = orderCreateInput(o, lines, {
      refunded,
      customerId,
      variantIds,
      companyLocationId: company?.companyLocationId,
      sourceTag: sourceTag("zss-order", o.id),
    });
    if (!order.lineItems?.length) {
      counters.skipped++;
      onLog(`↪︎ Skipped (every line was removed on the source store): ${o.name}`);
      continue;
    }
    if (o.purchasingEntity?.__typename === "PurchasingCompany" && !company) {
      notes.push(`B2B company "${o.purchasingEntity.company?.name}" not on this store, copied without it`);
    }
    const ship = mapAddress(o.shippingAddress);
    const bill = mapAddress(o.billingAddress);
    if (ship) order.shippingAddress = ship;
    if (bill) order.billingAddress = bill;

    try {
      const options = {
        sendReceipt: false,
        sendFulfillmentReceipt: false,
        inventoryBehaviour: "BYPASS",
      };
      let data = await createWithRetry(ctx, M_ORDER_CREATE, { order, options }, "orderCreate");
      let errs = data?.orderCreate?.userErrors;
      let sent = order;
      // Some stores want a location for a fulfilled order: give it this
      // store's first location, never a customer notification. The order is
      // never created unfulfilled instead.
      let locationTried = false;
      const retryWithLocation = async () => {
        locationTried = true;
        const locationId = await orderFulfillmentLocation(ctx);
        if (!locationId || sent.fulfillmentStatus !== "FULFILLED") return;
        sent = { ...sent, fulfillment: { locationId, notifyCustomer: false } };
        data = await createWithRetry(ctx, M_ORDER_CREATE, { order: sent, options }, "orderCreate");
        errs = data?.orderCreate?.userErrors;
      };
      // A fulfilment error (its field path or message names fulfilment) is
      // answered with a location first, payment records still attached.
      if (errs?.length && /fulfil/i.test(errText(errs))) await retryWithLocation();
      // Recorded payments or the B2B location refused: once more without
      // them (the paid/refunded status is still set). Never unfulfilled.
      // Fulfilment errors (e.g. order.fulfillment.locationId) don't count.
      const otherErrs = (errs || []).filter((e) => !/fulfil/i.test(errText([e])));
      if (otherErrs.length && (sent.transactions || sent.companyLocationId) && /transaction|gateway|amount|company|location|kind|parent/i.test(errText(otherErrs))) {
        notes.push(`copied without ${sent.transactions ? "payment records" : "B2B location"} (${errText(otherErrs).slice(0, 80)})`);
        sent = orderFallbackInput(sent, financialStatus);
        data = await createWithRetry(ctx, M_ORDER_CREATE, { order: sent, options }, "orderCreate");
        errs = data?.orderCreate?.userErrors;
      }
      if (errs?.length && !locationTried && /fulfil|location/i.test(errText(errs))) {
        await retryWithLocation();
      }
      if (errs?.length && isAlreadyTaken(errs)) {
        counters.skipped++;
        onLog(`↪︎ Skipped: ${o.name} — ${errText(errs)}`);
      } else if (errs?.length) {
        counters.failed++;
        onLog(`✕ Order failed: ${o.name} — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.orderCreate?.order?.id);
        (ctx._copiedTags ??= new Set()).add(sourceTag("zss-order", o.id));
        const linked = variantIds.filter(Boolean).length;
        const extra = [
          linked ? `${linked}/${lines.length} item${lines.length === 1 ? "" : "s"} linked to products` : "",
          ...notes,
        ].filter(Boolean);
        onLog(`✓ Order: ${o.name}${extra.length ? ` (${extra.join("; ")})` : ""}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Order error: ${o.name} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(250);
  }
  }
  onLog(`Total ${seen} orders read.`);

  // Draft orders are migrated as part of the orders module — they share the
  // same per-plan quota (consume() below still checks the "orders" limit).
  await migrateDraftOrders(ctx);
}

// ═════════════════════════════════════════════════════════════════════════════
//  DRAFT ORDERS (part of the ORDERS module — shares the "orders" quota)
//  Recreates open draft orders with all their line items (linked to this
//  store's variants when found, else custom items), discounts, shipping,
//  customer, addresses, note and tags. Customer email/address still fall under
//  Protected Customer Data, so the source query is skipped (logged) until
//  access is live.
// ═════════════════════════════════════════════════════════════════════════════
const DRAFT_LINE_FIELDS = `
  title quantity sku taxable requiresShipping
  originalUnitPriceSet { ${ORDER_MONEY} presentmentMoney { amount currencyCode } }
  priceOverride { amount currencyCode }
  appliedDiscount { title description value valueType }
  customAttributes { key value }
  variant { title product { handle } }`;
const Q_DRAFT_MORE_LINES = `#graphql
  query DraftMoreLines($id: ID!, $cursor: String) {
    draftOrder(id: $id) {
      lineItems(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { ${DRAFT_LINE_FIELDS} } }
      }
    }
  }`;
const Q_DRAFT_ORDERS = `#graphql
  query DraftOrders($cursor: String) {
    draftOrders(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id name email phone poNumber note2 tags status taxExempt
        customer { id defaultEmailAddress { emailAddress } }
        ${PURCHASING_ENTITY}
        customAttributes { key value }
        appliedDiscount { title description value valueType }
        shippingLine { title originalPriceSet { ${ORDER_MONEY} } }
        lineItems(first: 50) {
          pageInfo { hasNextPage endCursor }
          edges { node { ${DRAFT_LINE_FIELDS} } }
        }
        shippingAddress {
          address1 address2 city provinceCode countryCodeV2 zip phone
          firstName lastName company
        }
        billingAddress {
          address1 address2 city provinceCode countryCodeV2 zip phone
          firstName lastName company
        }
      } }
    }
  }`;

const Q_TARGET_DRAFT_BY_NAME = `#graphql
  query DraftByName($q: String!) {
    draftOrders(first: 10, query: $q) { edges { node {
      id name email tags
      lineItems(first: 50) { edges { node { quantity } } }
    } } }
  }`;

const M_DRAFT_ORDER_CREATE = `#graphql
  mutation DraftOrderCreate($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder { id name }
      userErrors { field message }
    }
  }`;

async function migrateDraftOrders(ctx) {
  const { source, onLog, counters, hasQuota, consume } = ctx;
  onLog("Draft orders…");
  const drafts = await fetchAll(
    source,
    Q_DRAFT_ORDERS,
    "draftOrders",
    {},
    (n) => onLog(`Fetched ${n} draft orders…`),
  );
  onLog(`Total ${drafts.length} draft orders found. Importing…`);

  for (const o of drafts) {
    if (!hasQuota()) {
      onLog("Quota reached — stopping draft orders.");
      break;
    }
    if (!(await ctx.next(o.id, o.name))) continue;
    // A completed draft already became an order, which the orders step copies;
    // recreating it here would add a second, open copy of the same sale.
    if (o.status === "COMPLETED") {
      counters.skipped++;
      onLog(`↪︎ Skipped (completed draft, copied as an order): ${o.name}`);
      continue;
    }
    try {
      const copied = await alreadyCopied(ctx, o, {
        tagPrefix: "zss-draft",
        query: Q_TARGET_DRAFT_BY_NAME,
        root: "draftOrders",
      });
      if (copied) {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${o.name}`);
        continue;
      }
    } catch (err) {
      // Never create when we couldn't check: a re-run would add a duplicate
      // order, and orders have no unique key that would stop it.
      counters.failed++;
      onLog(`✕ Couldn't check whether ${o.name} was already copied — ${String(err.message).slice(0, 240)}`);
      continue;
    }

    // every line, not just the first 50
    if (o.lineItems?.pageInfo?.hasNextPage) {
      try {
        let cursor = o.lineItems.pageInfo.endCursor;
        while (cursor) {
          const d = await gql(source, Q_DRAFT_MORE_LINES, { id: o.id, cursor });
          const li = d?.draftOrder?.lineItems;
          o.lineItems.edges.push(...(li?.edges || []));
          cursor = li?.pageInfo?.hasNextPage ? li.pageInfo.endCursor : null;
        }
      } catch (err) {
        counters.failed++;
        onLog(`✕ Couldn't read all line items of ${o.name} — ${String(err.message).slice(0, 100)}`);
        continue;
      }
    }
    const lines = (o.lineItems?.edges || []).map((e) => e.node);
    if (lines.length === 0) {
      counters.skipped++;
      onLog(`↪︎ Skipped (no line items): ${o.name}`);
      continue;
    }
    const variantIds = [];
    for (const li of lines) variantIds.push(await targetVariantForLine(ctx, li));
    const customerId = await targetCustomerFor(ctx, o.customer, o.email);
    const purchasingCompany = await targetPurchasingCompany(ctx, o.purchasingEntity);
    const input = draftOrderInput(o, lines, {
      customerId,
      purchasingCompany,
      variantIds,
      sourceTag: sourceTag("zss-draft", o.id),
    });
    const ship = mapAddress(o.shippingAddress);
    const bill = mapAddress(o.billingAddress);
    if (ship) input.shippingAddress = ship;
    if (bill) input.billingAddress = bill;
    const isB2B = o.purchasingEntity?.__typename === "PurchasingCompany";

    try {
      let data = await createWithRetry(ctx, M_DRAFT_ORDER_CREATE, { input }, "draftOrderCreate");
      let errs = data?.draftOrderCreate?.userErrors;
      let note = isB2B && !input.purchasingEntity?.purchasingCompany
        ? `B2B company "${o.purchasingEntity.company?.name}" not matched on this store`
        : "";
      // the B2B company refused: keep the quote, tied to its customer
      if (errs?.length && input.purchasingEntity?.purchasingCompany) {
        note = `B2B company not set — ${errText(errs).slice(0, 80)}`;
        const { purchasingEntity, ...rest } = input;
        void purchasingEntity;
        if (customerId) rest.purchasingEntity = { customerId };
        data = await createWithRetry(ctx, M_DRAFT_ORDER_CREATE, { input: rest }, "draftOrderCreate");
        errs = data?.draftOrderCreate?.userErrors;
      }
      if (errs?.length && isAlreadyTaken(errs)) {
        counters.skipped++;
        onLog(`↪︎ Skipped: ${o.name} — ${errText(errs)}`);
      } else if (errs?.length) {
        counters.failed++;
        onLog(`✕ Draft order failed: ${o.name} — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.draftOrderCreate?.draftOrder?.id);
        (ctx._copiedTags ??= new Set()).add(sourceTag("zss-draft", o.id));
        onLog(`✓ Draft order: ${o.name}${note ? ` (${note})` : ""}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(
        `✕ Draft order error: ${o.name} — ${String(err.message).slice(0, 120)}`,
      );
    }
    await sleep(250);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  URL REDIRECTS
// ═════════════════════════════════════════════════════════════════════════════
const Q_REDIRECTS = `#graphql
  query Redirects($cursor: String) {
    urlRedirects(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id path target } }
    }
  }`;

const M_REDIRECT_CREATE = `#graphql
  mutation CreateRedirect($redirect: UrlRedirectInput!) {
    urlRedirectCreate(urlRedirect: $redirect) {
      urlRedirect { id }
      userErrors { field message }
    }
  }`;

const M_REDIRECT_UPDATE = `#graphql
  mutation UpdateRedirect($id: ID!, $redirect: UrlRedirectInput!) {
    urlRedirectUpdate(id: $id, urlRedirect: $redirect) {
      urlRedirect { id }
      userErrors { field message }
    }
  }`;

const Q_TARGET_REDIRECT_BY_PATH = `#graphql
  query RedirectByPath($q: String!, $cursor: String) {
    urlRedirects(first: 100, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      edges { node { id path target } }
    }
  }`;

// this store's redirect for exactly this path, or null. The path search is
// fuzzy ("/a" also returns "/a-b", "/a/c", …), so results are paged until the
// exact path turns up. Throws when it can't be read.
async function findTargetRedirect(ctx, path) {
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const rr = await gql(ctx.target, Q_TARGET_REDIRECT_BY_PATH, { q: `path:${qv(path)}`, cursor });
    const conn = rr?.urlRedirects;
    const hit = (conn?.edges || []).map((e) => e.node).find((n) => n.path === path);
    if (hit) return hit;
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) return null;
  }
  return null;
}

// sync: point an existing redirect where the source's points
async function updateRedirect(ctx, existingRedirect, r) {
  const { target, onLog, counters } = ctx;
  if (redirectUnchanged(existingRedirect, r)) {
    counters.skipped++;
    onLog(`↪︎ Skipped (unchanged): ${r.path}`);
    return;
  }
  if (
    ctx.backup &&
    !(await ctx.backup.raw("redirect", existingRedirect.id, r.path, { path: existingRedirect.path, target: existingRedirect.target }))
  ) {
    return;
  }
  try {
    const upd = await gql(target, M_REDIRECT_UPDATE, {
      id: existingRedirect.id,
      redirect: { path: r.path, target: r.target },
    });
    const uerrs = upd?.urlRedirectUpdate?.userErrors;
    if (uerrs?.length) {
      counters.failed++;
      onLog(`✕ Update failed: ${r.path} — ${errText(uerrs)}`);
    } else {
      counters.updated++;
      onLog(`↻ Updated: ${r.path} → ${r.target}`);
    }
  } catch (err) {
    counters.failed++;
    onLog(`✕ Update error: ${r.path} — ${String(err.message).slice(0, 120)}`);
  }
}

async function migrateRedirects(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const redirects = await fetchAll(
    source,
    Q_REDIRECTS,
    "urlRedirects",
    {},
    (n) => onLog(`Fetched ${n} URL redirects…`),
  );
  onLog(`Total ${redirects.length} redirects found. Importing…`);

  for (const r of redirects) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping redirects.");
      break;
    }
    if (!(await ctx.next(r.id || r.path, r.path))) continue;
    // find existing redirect by path
    let existingRedirect = null;
    try {
      existingRedirect = await findTargetRedirect(ctx, r.path);
    } catch {
      /* unreadable: the create below is refused as "taken" if it is here */
    }

    if (existingRedirect) {
      if (ctx.mode !== "sync") {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${r.path}`);
        await sleep(120);
        continue;
      }
      await updateRedirect(ctx, existingRedirect, r);
      await sleep(120);
      continue;
    }

    if (!ctx.canCreate()) {
      ctx.notCreated(r.path);
      continue;
    }

    try {
      const data = await gql(target, M_REDIRECT_CREATE, {
        redirect: { path: r.path, target: r.target },
      });
      const errs = data?.urlRedirectCreate?.userErrors;
      const taken = errs?.length && (isAlreadyTaken(errs) || /taken/i.test(errText(errs)));
      // already here although the lookup missed it: a sync still updates it
      const found = taken && ctx.mode === "sync" ? await findTargetRedirect(ctx, r.path).catch(() => null) : null;
      if (found) {
        await updateRedirect(ctx, found, r);
      } else if (errs?.length) {
        // "already taken" means it is already here; anything else is a failure
        counters[taken ? "skipped" : "failed"]++;
        onLog(`${taken ? "↪︎ Skipped" : "✕ Failed"}: ${r.path} — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.urlRedirectCreate?.urlRedirect?.id);
        onLog(`✓ Redirect: ${r.path} → ${r.target}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(
        `✕ Redirect error: ${r.path} — ${String(err.message).slice(0, 120)}`,
      );
    }
    await sleep(120);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  BLOG POSTS (blogs + articles)
// ═════════════════════════════════════════════════════════════════════════════
const Q_BLOGS = `#graphql
  query Blogs($cursor: String) {
    blogs(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title handle commentPolicy templateSuffix
        metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key value type } } }
      } }
    }
  }`;

const M_BLOG_UPDATE = `#graphql
  mutation UpdateBlog($id: ID!, $blog: BlogUpdateInput!) {
    blogUpdate(id: $id, blog: $blog) {
      blog { id handle }
      userErrors { field message }
    }
  }`;

// blogCreate / blogUpdate, retried without metafields if those are refused,
// so one bad metafield doesn't cost the blog (and every article in it).
async function writeBlog(ctx, mutation, root, variables, title) {
  const { data: d, errs } = await sendDroppingBadMetafields(ctx, `${title} (blog)`, variables.blog, async (blog) => {
    const data = await gql(ctx.target, mutation, { ...variables, blog });
    return { data, errs: data?.[root]?.userErrors };
  });
  return { id: d?.[root]?.blog?.id ?? null, errs };
}

// articles are paginated separately so blogs with 100+ posts migrate fully
const Q_BLOG_ARTICLES = `#graphql
  query BlogArticles($id: ID!, $cursor: String) {
    blog(id: $id) {
      articles(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node {
          id title handle body summary tags isPublished publishedAt templateSuffix
          author { name }
          image { url altText }
          metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key value type } } }
        } }
      }
    }
  }`;

// Same trap as menus: `blogs(query:)` has no `handle:` term, so the filter was
// ignored and the FIRST blog came back for every source blog — which silently
// filed every article into the wrong blog. Match exactly against a full listing.
const Q_TARGET_BLOGS_ALL = `#graphql
  query TargetBlogs($cursor: String) {
    blogs(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id handle } }
    }
  }`;

const M_BLOG_CREATE = `#graphql
  mutation CreateBlog($blog: BlogCreateInput!) {
    blogCreate(blog: $blog) {
      blog { id handle }
      userErrors { field message }
    }
  }`;

// Shopify fetches an article's featured image itself, from the source store's
// CDN, while the mutation runs. When that fetch times out it rejects the whole
// article — so a slow image silently costs the merchant the entire post. The
// text is worth far more than the picture, so callers retry without the image
// when this is what went wrong.
function isImageFetchError(errs) {
  return (errs || []).some((e) =>
    /image upload failed|failed to download|image .*(timeout|could not be)/i.test(
      String(e?.message || ""),
    ),
  );
}

const M_ARTICLE_CREATE = `#graphql
  mutation CreateArticle($article: ArticleCreateInput!) {
    articleCreate(article: $article) {
      article { id handle }
      userErrors { field message }
    }
  }`;

// fetch every article of a source blog, following pagination
async function fetchAllArticles(source, blogId) {
  let cursor = null;
  const all = [];
  do {
    const data = await gql(source, Q_BLOG_ARTICLES, { id: blogId, cursor });
    const conn = data?.blog?.articles;
    for (const e of conn?.edges ?? []) all.push(e.node);
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (cursor) await sleep(250);
  } while (cursor);
  return all;
}

const M_ARTICLE_UPDATE = `#graphql
  mutation UpdateArticle($id: ID!, $article: ArticleUpdateInput!) {
    articleUpdate(id: $id, article: $article) {
      article { id handle }
      userErrors { field message }
    }
  }`;

const Q_TARGET_ARTICLE = `#graphql
  query TargetArticle($id: ID!, $cursor: String) {
    blog(id: $id) {
      articles(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node { id handle image { url altText } } }
      }
    }
  }`;

// how many articles a blog that couldn't be made here leaves behind (≥ 1)
async function blogArticleCount(source, blogId) {
  try {
    return Math.max(1, (await fetchAllArticles(source, blogId)).length);
  } catch {
    return 1;
  }
}

async function migrateBlogPosts(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const blogs = await fetchAll(source, Q_BLOGS, "blogs", {}, (n) =>
    onLog(`Fetched ${n} blogs…`),
  );
  onLog(`Total ${blogs.length} blogs found. Importing articles…`);

  // handle → id map of existing target blogs (see Q_TARGET_BLOGS_ALL)
  // Unreadable: the step stops rather than create every blog a second time.
  const targetBlogs = new Map();
  try {
    const existing = await fetchAll(target, Q_TARGET_BLOGS_ALL, "blogs");
    for (const tb of existing) targetBlogs.set(tb.handle, tb.id);
  } catch (err) {
    throw new Error(`couldn't list this store's blogs, so no posts were copied (to avoid duplicates) — ${String(err.message).slice(0, 100)}`);
  }

  for (const blog of blogs) {
    // ensure a blog with this handle exists on the target (exact match)
    let targetBlogId = targetBlogs.get(blog.handle) ?? null;

    // comment policy, template and metafields travel with the blog
    const blogFields = {
      title: blog.title,
      handle: blog.handle,
      commentPolicy: blog.commentPolicy || undefined,
      templateSuffix: blog.templateSuffix || null,
    };
    try {
      const mf = await metafieldsInput(ctx, blog);
      if (mf.length) blogFields.metafields = mf;
    } catch {
      /* metafields unreadable: the blog is still copied */
    }

    // the blog before's last post is finished with
    await ctx.closeItem();
    // dry run: a blog this store lacks would be created, and every article
    // in it with it (nothing is written)
    let blogWouldBeCreated = false;
    if (!targetBlogId && ctx.dryRun) {
      blogWouldBeCreated = true;
      onLog(`• Would create blog: ${blog.title}`);
    } else if (!targetBlogId && !ctx.canCreate()) {
      // no posts can be created (quota): an empty blog isn't made either
      let n = 0;
      try {
        n = (await fetchAllArticles(source, blog.id)).length;
      } catch {
        n = 0;
      }
      counters.skipped += Math.max(1, n);
      onLog(`↪︎ Skipped (quota reached, not created): blog ${blog.title}${n ? ` and its ${n} article(s)` : ""}`);
      continue;
    } else if (!targetBlogId) {
      try {
        const { id: createdId, errs: berrs } = await writeBlog(
          ctx,
          M_BLOG_CREATE,
          "blogCreate",
          { blog: blogFields },
          blog.title,
        );
        targetBlogId = createdId;
        if (targetBlogId) {
          targetBlogs.set(blog.handle, targetBlogId);
          ctx.record(targetBlogId); // for Undo (no quota)
          onLog(`✓ Blog ready: ${blog.title}`);
        } else if (berrs?.length) {
          onLog(`✕ Blog failed: ${blog.title} — ${errText(berrs)}`);
        }
      } catch (err) {
        onLog(
          `✕ Blog failed: ${blog.title} — ${String(err.message).slice(0, 100)}`,
        );
      }
      // no blog here: its articles can't be copied, and each is a failure
      if (!targetBlogId) counters.failed += await blogArticleCount(source, blog.id);
    } else if (ctx.mode === "sync" && !ctx.dryRun) {
      try {
        const { handle, ...update } = blogFields;
        void handle;
        if (await syncUnchanged(ctx, "blog", targetBlogId, update)) {
          onLog(`↪︎ Blog unchanged: ${blog.title}`);
        } else {
          const { errs } = await writeBlog(ctx, M_BLOG_UPDATE, "blogUpdate", { id: targetBlogId, blog: update }, blog.title);
          onLog(errs?.length ? `⚠ Blog settings not updated: ${blog.title} — ${errText(errs)}` : `↻ Blog updated: ${blog.title}`);
        }
      } catch (err) {
        onLog(`⚠ Blog settings not updated: ${blog.title} — ${String(err.message).slice(0, 100)}`);
      }
    } else {
      onLog(`↪︎ Blog exists: ${blog.title}`);
    }
    if (!targetBlogId && !blogWouldBeCreated) continue;

    // a failure reading one blog's articles must not abort the whole module
    let articles = [];
    try {
      articles = await fetchAllArticles(source, blog.id);
    } catch (err) {
      counters.failed++;
      onLog(
        `✕ Could not read articles of ${blog.title} — ${String(err.message).slice(0, 120)}`,
      );
      continue;
    }
    onLog(`${articles.length} article(s) in ${blog.title}…`);

    // map existing target articles by handle (for sync updates)
    const targetArticles = {};
    const targetArticleImages = {}; // handle → { url, altText } | null
    try {
      let acur = null;
      if (targetBlogId) {
        do {
          const ad = await gql(target, Q_TARGET_ARTICLE, {
            id: targetBlogId,
            cursor: acur,
          });
          const aconn = ad?.blog?.articles;
          for (const e of aconn?.edges ?? []) {
            targetArticles[e.node.handle] = e.node.id;
            targetArticleImages[e.node.handle] = e.node.image || null;
          }
          acur = aconn?.pageInfo?.hasNextPage ? aconn.pageInfo.endCursor : null;
          if (acur) await sleep(200);
        } while (acur);
      }
    } catch (err) {
      // unknown which posts are here: copying would duplicate them
      counters.failed += Math.max(1, articles.length);
      onLog(`✕ Posts of ${blog.title} not copied — this store's posts in it couldn't be listed (${String(err.message).slice(0, 100)})`);
      continue;
    }
    for (const [i, a] of articles.entries()) {
      if (ctx.stopOnQuota()) {
        onLog("Quota reached — stopping blog posts.");
        return;
      }
      if (i % AHEAD === 0) await ctx.prepareTexts(articles.slice(i, i + AHEAD), (x) => x.body, (x) => !!targetArticles[x.handle]);
      if (!(await ctx.next(a.id, a.title))) continue;
      if (ctx.mode === "sync" || !targetArticles[a.handle]) a.body = await ctx.moveTextImages(a.body, targetArticles[a.handle]);
      const articleMf = await metafieldsInput(ctx, a);
      const article = {
        blogId: targetBlogId,
        title: a.title,
        handle: a.handle,
        body: a.body,
        summary: a.summary || undefined,
        tags: a.tags || [],
        isPublished: a.isPublished,
        templateSuffix: a.templateSuffix || null,
        publishDate: a.publishedAt || undefined,
        author: a.author?.name ? { name: a.author.name } : undefined,
      };
      if (articleMf.length) article.metafields = articleMf;
      if (a.image?.url) {
        article.image = { url: a.image.url, altText: a.image.altText || "" };
      }
      const existingArticleId = targetArticles[a.handle];
      if (existingArticleId) {
        if (ctx.mode !== "sync") {
          counters.skipped++;
          onLog(`↪︎ Skipped (exists): ${a.title}`);
          await sleep(160);
          continue;
        }
        try {
          // articleUpdate doesn't take blogId; drop it from the payload
          const articleNoBlog = { ...article };
          delete articleNoBlog.blogId;
          // the featured image is sent only when its file or alt text differs
          // from this store's (re-sending the same file stores a new copy)
          if (
            articleNoBlog.image &&
            !collectionImageNeeded({ src: a.image?.url, altText: a.image?.altText }, targetArticleImages[a.handle])
          ) {
            delete articleNoBlog.image;
          }
          if (await syncUnchanged(ctx, "article", existingArticleId, articleNoBlog)) {
            // the same here already: nothing sent, nothing to back up
            counters.skipped++;
            onLog(`↪︎ Skipped (unchanged): ${a.title}`);
            await sleep(160);
            continue;
          }
          if (ctx.backup && !(await ctx.backup.article(existingArticleId, a.title, articleNoBlog))) {
            await sleep(160);
            continue;
          }
          const sent = await sendDroppingBadMetafields(
            ctx,
            a.title,
            articleNoBlog,
            async (article) => {
              const d = await gql(target, M_ARTICLE_UPDATE, { id: existingArticleId, article });
              return { data: d, errs: d?.articleUpdate?.userErrors };
            },
            { skip: isImageFetchError },
          );
          let upd = sent.data;
          let uerrs = sent.errs;

          // Same trade as the create path: keep the post's text up to date
          // even when its image can't be re-fetched.
          if (uerrs?.length && sent.input.image && isImageFetchError(uerrs)) {
            const noImage = { ...sent.input };
            delete noImage.image;
            upd = await gql(target, M_ARTICLE_UPDATE, {
              id: existingArticleId,
              article: noImage,
            });
            uerrs = upd?.articleUpdate?.userErrors;
            if (!uerrs?.length) {
              counters.updated++;
              onLog(
                `↻ Updated: ${a.title} — ⚠ featured image left as it was, Shopify couldn't fetch the new one.`,
              );
              await sleep(160);
              continue;
            }
          }

          if (uerrs?.length) {
            counters.failed++;
            onLog(`✕ Update failed: ${a.title} — ${errText(uerrs)}`);
          } else {
            counters.updated++;
            onLog(`↻ Updated: ${a.title}`);
          }
        } catch (err) {
          counters.failed++;
          onLog(
            `✕ Update error: ${a.title} — ${String(err.message).slice(0, 120)}`,
          );
        }
        await sleep(160);
        continue;
      }

      if (!ctx.canCreate()) {
        ctx.notCreated(a.title);
        await sleep(160);
        continue;
      }

      // ArticleCreateInput.author is required, but a source article can have
      // none (e.g. one an app imported): give it a neutral author on create.
      if (!article.author) article.author = { name: "Staff" };

      try {
        const sent = await sendDroppingBadMetafields(
          ctx,
          a.title,
          article,
          async (input) => {
            const d = await gql(target, M_ARTICLE_CREATE, { article: input });
            return { data: d, errs: d?.articleCreate?.userErrors };
          },
          { skip: isImageFetchError },
        );
        let data = sent.data;
        let errs = sent.errs;

        // Losing a whole post because its picture was slow to download is the
        // wrong trade. Try again without the image and tell the merchant which
        // posts need one re-attached.
        if (errs?.length && sent.input.image && isImageFetchError(errs)) {
          const articleNoImage = { ...sent.input };
          delete articleNoImage.image;
          data = await gql(target, M_ARTICLE_CREATE, {
            article: articleNoImage,
          });
          errs = data?.articleCreate?.userErrors;
          if (!errs?.length) {
            counters.created++;
            consume(data?.articleCreate?.article?.id);
            onLog(
              `✓ Article: ${a.title} — ⚠ featured image skipped, Shopify couldn't fetch it in time; re-add it in the target store.`,
            );
            await sleep(160);
            continue;
          }
        }

        if (errs?.length) {
          // "already taken" means it is already here; anything else is a failure
          const taken = isAlreadyTaken(errs);
          counters[taken ? "skipped" : "failed"]++;
          onLog(`${taken ? "↪︎ Skipped article" : "✕ Article failed"}: ${a.title} — ${errText(errs)}`);
        } else {
          counters.created++;
          consume(data?.articleCreate?.article?.id);
          onLog(`✓ Article: ${a.title}`);
        }
      } catch (err) {
        counters.failed++;
        onLog(
          `✕ Article error: ${a.title} — ${String(err.message).slice(0, 120)}`,
        );
      }
      await sleep(160);
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  MENUS (online store navigation)
//
//  Resource-bound items (collection/product/page links) reference gids that
//  differ between stores, so those are recreated as plain URL (HTTP) links —
//  the path usually still resolves when handles match. Front-page / search /
//  http items copy across directly.
// ═════════════════════════════════════════════════════════════════════════════
const Q_MENUS = `#graphql
  query Menus($cursor: String) {
    menus(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id title handle
        items { id title type url tags resourceId
          items { id title type url tags resourceId
            items { id title type url tags resourceId
              items { id title type url tags resourceId }
            }
          }
        }
      } }
    }
  }`;

// Exact-match handle lookup via a full listing. The `menus(query:)` filter does
// NOT support a `handle:` term — it silently ignores the unsupported term and
// returns the store's FIRST menu, so every source menu looked like it already
// existed on the target and nothing was ever created.
const Q_TARGET_MENUS_ALL = `#graphql
  query TargetMenus($cursor: String) {
    menus(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id handle } }
    }
  }`;

const M_MENU_CREATE = `#graphql
  mutation CreateMenu($title: String!, $handle: String!, $items: [MenuItemCreateInput!]!) {
    menuCreate(title: $title, handle: $handle, items: $items) {
      menu { id handle }
      userErrors { field message }
    }
  }`;

// Items sent without ids replace the menu's current items wholesale.
const M_MENU_UPDATE = `#graphql
  mutation UpdateMenu($id: ID!, $title: String!, $handle: String, $items: [MenuItemUpdateInput!]!) {
    menuUpdate(id: $id, title: $title, handle: $handle, items: $items) {
      menu { id handle }
      userErrors { field message }
    }
  }`;

// types that need a resourceId we can't map across stores → fall back to URL
const RESOURCE_MENU_TYPES = new Set([
  "COLLECTION",
  "PRODUCT",
  "PAGE",
  "BLOG",
  "ARTICLE",
  "CATALOG",
  "SHOP_POLICY",
]);

// Resource-bound item urls are absolute and point at the SOURCE store
// (https://source.myshopify.com/collections/x). Strip the origin so the link
// resolves against the TARGET storefront instead of sending shoppers back to
// the source. External HTTP links the merchant authored are left untouched.
function relativizeUrl(url) {
  if (!url) return "/";
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}${u.hash}` || "/";
  } catch {
    return url.startsWith("/") ? url : "/";
  }
}

// Links to customer account pages (Orders, Profile) point at the source
// store's own account pages by id; the target has its own and Shopify
// rejects any other. Such links are dropped rather than failing the menu,
// unless `acct` (a sync: this store's own account links in the menu being
// replaced, lib/menu-account-items.js) has the same link.
async function mapMenuItems(ctx, items, acct = null) {
  const out = [];
  for (const i of items || []) {
    if (i.type === "CUSTOMER_ACCOUNT_PAGE") {
      const own = takeAccountItem(acct, i);
      if (own) out.push(own);
      continue;
    }
    const node = await mapMenuItem(ctx, i, acct);
    if (node) out.push(node);
  }
  return out;
}

// Menus Shopify creates and manages on every store itself.
const SYSTEM_MENU_HANDLES = new Set(["customer-account-main-menu"]);

// Menu item types that link a resource and can point at the target's own copy
// of it (resourceId); a link that can't be resolved falls back to a URL.
const LINKABLE_MENU_TYPES = new Set(["COLLECTION", "PRODUCT", "PAGE", "BLOG", "ARTICLE", "METAOBJECT"]);

// source blog handle (from the item's /blogs/<handle> url) → target blog id
async function targetBlogIdForMenu(ctx, url) {
  const handle = /\/blogs\/([^/?#]+)/.exec(relativizeUrl(url))?.[1];
  if (!handle) return null;
  if (!ctx._menuBlogs) {
    ctx._menuBlogs = new Map();
    try {
      for (const b of await fetchAll(ctx.target, Q_TARGET_BLOGS_ALL, "blogs")) ctx._menuBlogs.set(b.handle, b.id);
    } catch {
      /* no index — blog links stay URLs */
    }
  }
  return ctx._menuBlogs.get(decodeURIComponent(handle)) || null;
}

async function mapMenuItem(ctx, item, acct = null) {
  // Point the link at this store's own product/collection/page/blog/article/
  // metaobject when it is here, so it keeps working if the handle changes.
  let resourceId = null;
  if (LINKABLE_MENU_TYPES.has(item.type)) {
    try {
      resourceId =
        item.type === "BLOG"
          ? await targetBlogIdForMenu(ctx, item.url)
          : item.resourceId
            ? await mapGid(ctx, item.resourceId)
            : null;
    } catch {
      resourceId = null;
    }
  }
  if (item.type === "METAOBJECT" && !resourceId && !item.url) {
    ctx.onLog(`  ⚠ Menu link "${item.title}" left out — the metaobject it opens isn't on this store`);
    return null;
  }
  const isResource = !resourceId && (RESOURCE_MENU_TYPES.has(item.type) || item.type === "METAOBJECT");
  const node = {
    title: item.title,
    type: isResource ? "HTTP" : item.type,
    tags: item.tags || [],
  };
  if (resourceId) node.resourceId = resourceId;
  // FRONTPAGE / SEARCH don't take a url, a linked resource goes by its id;
  // everything else uses the source url
  if (node.type !== "FRONTPAGE" && node.type !== "SEARCH" && !resourceId) {
    node.url = isResource ? relativizeUrl(item.url) : item.url || "/";
  }
  if (item.items?.length) {
    node.items = await mapMenuItems(ctx, item.items, acct);
  }
  return node;
}

async function migrateMenus(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const menus = await fetchAll(source, Q_MENUS, "menus", {}, (n) =>
    onLog(`Fetched ${n} menus…`),
  );
  onLog(`Total ${menus.length} menus found. Importing…`);

  // handle → id map of existing target menus (exact match; see Q_TARGET_MENUS_ALL)
  const targetMenus = new Map();
  try {
    const existing = await fetchAll(target, Q_TARGET_MENUS_ALL, "menus");
    for (const tm of existing) targetMenus.set(tm.handle, tm.id);
    onLog(`${targetMenus.size} menu(s) already on target.`);
  } catch (err) {
    // unknown which menus are here: creating would duplicate them
    throw new Error(`couldn't list this store's menus, so none were copied (to avoid duplicates) — ${String(err.message).slice(0, 100)}`);
  }

  for (const m of menus) {
    if (!(await ctx.next(m.id, m.title))) continue;
    if (SYSTEM_MENU_HANDLES.has(m.handle)) {
      counters.skipped++;
      onLog(`↪︎ Skipped: ${m.title} — Shopify manages this menu on each store`);
      continue;
    }
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping menus.");
      break;
    }
    // Every new store ships with "main-menu" and "footer", so create-only meant
    // the two menus merchants care about never came across. Sync replaces the
    // target menu's items with the source's (updates cost no quota).
    const existingMenuId = targetMenus.get(m.handle);
    if (existingMenuId) {
      if (ctx.mode !== "sync") {
        counters.skipped++;
        onLog(
          `↪︎ Skipped (exists): ${m.title} [${m.handle}] — run Sync Changes to replace its links with the source's`,
        );
        continue;
      }
      if (ctx.backup && !(await ctx.backup.menu(existingMenuId, m.title))) {
        await sleep(180);
        continue;
      }
      try {
        // this store's own account links (Orders, Profile) in the menu being
        // replaced: kept, since the source's can't be sent here
        let acct = [];
        try {
          const cur = await gql(target, Q_BACKUP_MENU, { id: existingMenuId });
          acct = accountItemPool(cur?.menu?.items);
        } catch (err) {
          onLog(`  ⚠ ${m.title}: couldn't read this store's account links — ${String(err.message).slice(0, 100)}`);
        }
        const items = await mapMenuItems(ctx, m.items, acct);
        // ones the source menu doesn't have go at the end
        for (const left of acct) items.push(accountItemInput(left));
        const data = await gql(target, M_MENU_UPDATE, {
          id: existingMenuId,
          title: m.title,
          handle: m.handle,
          items,
        });
        const errs = data?.menuUpdate?.userErrors;
        if (errs?.length) {
          counters.failed++;
          onLog(`✕ Update failed: ${m.title} — ${errText(errs)}`);
        } else {
          counters.updated++;
          onLog(`↻ Updated menu: ${m.title}`);
        }
      } catch (err) {
        counters.failed++;
        onLog(`✕ Menu error: ${m.title} — ${String(err.message).slice(0, 120)}`);
      }
      await sleep(180);
      continue;
    }

    if (!ctx.canCreate()) {
      ctx.notCreated(m.title);
      continue;
    }

    try {
      const data = await gql(target, M_MENU_CREATE, {
        title: m.title,
        handle: m.handle,
        items: await mapMenuItems(ctx, m.items),
      });
      const errs = data?.menuCreate?.userErrors;
      if (errs?.length) {
        counters.failed++;
        onLog(`✕ Failed: ${m.title} — ${errText(errs)}`);
      } else {
        counters.created++;
        consume(data?.menuCreate?.menu?.id);
        onLog(`✓ Menu: ${m.title}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Menu error: ${m.title} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(180);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  DISCOUNTS
//
//  Recreates code and automatic discounts of the basic (percentage or fixed
//  amount), free-shipping and Buy X Get Y kinds, with their product, collection
//  and variant targets mapped by handle / SKU, minimums, usage limits and
//  combinations. Discounts for specific customers or segments are copied for
//  the customers / segments found on this store (never opened up to everyone).
//  App (Function) discounts belong to another app and are logged and skipped.
// ═════════════════════════════════════════════════════════════════════════════
// Which items a discount applies to. Ids don't cross stores, so products and
// collections are carried by handle and variants by SKU.
const DISCOUNT_ITEMS = `
  __typename
  ... on DiscountProducts {
    products(first: 250) { pageInfo { hasNextPage } nodes { handle } }
    productVariants(first: 250) { pageInfo { hasNextPage } nodes { sku } }
  }
  ... on DiscountCollections { collections(first: 250) { pageInfo { hasNextPage } nodes { handle } } }`;

const DISCOUNT_MINIMUM = `
  minimumRequirement {
    __typename
    ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
    ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
  }`;

const DISCOUNT_COMBINES = `combinesWith { orderDiscounts productDiscounts shippingDiscounts }`;

const Q_DISCOUNTS = `#graphql
  query Discounts($cursor: String) {
    discountNodes(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id
        discount {
          __typename
          ... on DiscountCodeBasic {
            title status startsAt endsAt appliesOncePerCustomer usageLimit recurringCycleLimit
            ${DISCOUNT_COMBINES}
            ${DISCOUNT_MINIMUM}
            context { __typename }
            codes(first: 1) { edges { node { code asyncUsageCount } } }
            codesCount { count }
            customerGets {
              items { ${DISCOUNT_ITEMS} }
              value {
                __typename
                ... on DiscountPercentage { percentage }
                ... on DiscountAmount { amount { amount } appliesOnEachItem }
              }
              appliesOnSubscription appliesOnOneTimePurchase
            }
          }
          ... on DiscountAutomaticBasic {
            title status startsAt endsAt autoCycleLimit: recurringCycleLimit
            ${DISCOUNT_COMBINES}
            ${DISCOUNT_MINIMUM}
            context { __typename }
            customerGets {
              items { ${DISCOUNT_ITEMS} }
              value {
                __typename
                ... on DiscountPercentage { percentage }
                ... on DiscountAmount { amount { amount } appliesOnEachItem }
              }
              appliesOnSubscription appliesOnOneTimePurchase
            }
          }
          ... on DiscountCodeFreeShipping {
            title status startsAt endsAt appliesOncePerCustomer usageLimit
            appliesOnSubscription appliesOnOneTimePurchase shippingCycleLimit: recurringCycleLimit
            ${DISCOUNT_COMBINES}
            ${DISCOUNT_MINIMUM}
            context { __typename }
            destinationSelection { __typename ... on DiscountCountries { countries includeRestOfWorld } }
            maximumShippingPrice { amount }
            codes(first: 1) { edges { node { code asyncUsageCount } } }
            codesCount { count }
          }
          ... on DiscountAutomaticFreeShipping {
            title status startsAt endsAt
            appliesOnSubscription appliesOnOneTimePurchase autoShippingCycleLimit: recurringCycleLimit
            ${DISCOUNT_COMBINES}
            ${DISCOUNT_MINIMUM}
            context { __typename }
            destinationSelection { __typename ... on DiscountCountries { countries includeRestOfWorld } }
            maximumShippingPrice { amount }
          }
          ... on DiscountCodeBxgy {
            title status startsAt endsAt usesPerOrderLimit appliesOncePerCustomer usageLimit
            ${DISCOUNT_COMBINES}
            context { __typename }
            codes(first: 1) { edges { node { code asyncUsageCount } } }
            codesCount { count }
            customerBuys {
              items { ${DISCOUNT_ITEMS} }
              value {
                __typename
                ... on DiscountQuantity { quantity }
                ... on DiscountPurchaseAmount { amount }
              }
            }
            customerGets {
              items { ${DISCOUNT_ITEMS} }
              value {
                __typename
                ... on DiscountOnQuantity {
                  quantity { quantity }
                  effect {
                    __typename
                    ... on DiscountPercentage { percentage }
                    ... on DiscountAmount { amount { amount } }
                  }
                }
                ... on DiscountPercentage { percentage }
              }
              appliesOnSubscription appliesOnOneTimePurchase
            }
          }
          ... on DiscountAutomaticBxgy {
            title status startsAt endsAt usesPerOrderLimit
            ${DISCOUNT_COMBINES}
            context { __typename }
            customerBuys {
              items { ${DISCOUNT_ITEMS} }
              value {
                __typename
                ... on DiscountQuantity { quantity }
                ... on DiscountPurchaseAmount { amount }
              }
            }
            customerGets {
              items { ${DISCOUNT_ITEMS} }
              value {
                __typename
                ... on DiscountOnQuantity {
                  quantity { quantity }
                  effect {
                    __typename
                    ... on DiscountPercentage { percentage }
                    ... on DiscountAmount { amount { amount } }
                  }
                }
                ... on DiscountPercentage { percentage }
              }
              appliesOnSubscription appliesOnOneTimePurchase
            }
          }
        }
      } }
    }
  }`;

// Discounts used to be recreated against ALL items, with no minimum, usage
// limit or customer eligibility — so "10% off Sale, orders over $100, first 50
// uses" became 10% off everything, forever, for everyone. Each restriction is
// now carried over, and a discount whose restriction can't be reproduced on
// the target is skipped (with the reason) rather than created wider.

// → DiscountItemsInput, or { error } when something can't be found on target
async function discountItemsInput(ctx, items) {
  const kind = items?.__typename;
  // More than 250 targets: copying only the first 250 would quietly make the
  // discount narrower than the original, so it is reported instead.
  if (
    items?.products?.pageInfo?.hasNextPage ||
    items?.productVariants?.pageInfo?.hasNextPage ||
    items?.collections?.pageInfo?.hasNextPage
  ) {
    return { error: "it applies to more than 250 products, variants or collections — recreate it by hand" };
  }
  if (!kind || kind === "AllDiscountItems") return { input: { all: true } };

  if (kind === "DiscountCollections") {
    const ids = [];
    for (const c of items.collections?.nodes || []) {
      const d = await gql(ctx.target, Q_TARGET_COLLECTION_BY_HANDLE, {
        handle: c.handle,
      });
      const id = d?.collectionByHandle?.id || ctx.placeholder?.("collection", c.handle);
      if (!id) return { error: `collection "${c.handle}" isn't on this store yet` };
      ids.push(id);
    }
    return { input: { collections: { add: ids } } };
  }

  if (kind === "DiscountProducts") {
    const productsToAdd = [];
    const productVariantsToAdd = [];
    for (const p of items.products?.nodes || []) {
      const d = await gql(ctx.target, Q_TARGET_PRODUCT_ID_BY_HANDLE, {
        handle: p.handle,
      });
      const id = d?.productByHandle?.id || ctx.placeholder?.("product", p.handle);
      if (!id) return { error: `product "${p.handle}" isn't on this store yet` };
      productsToAdd.push(id);
    }
    for (const v of items.productVariants?.nodes || []) {
      if (!v.sku) return { error: "a variant without a SKU can't be matched" };
      const ids = await targetVariantsWithSku(ctx, v.sku);
      if (ids.length > 1) return { error: `SKU ${v.sku} is on several variants of this store` };
      const id = ids[0] || ctx.placeholder?.("sku", v.sku.trim());
      if (!id) return { error: `variant SKU "${v.sku}" isn't on this store yet` };
      productVariantsToAdd.push(id);
    }
    return { input: { products: { productsToAdd, productVariantsToAdd } } };
  }

  return { error: `item scope ${kind} isn't supported` };
}

function minimumRequirementInput(min) {
  if (min?.__typename === "DiscountMinimumQuantity") {
    return {
      quantity: {
        greaterThanOrEqualToQuantity: String(min.greaterThanOrEqualToQuantity),
      },
    };
  }
  if (min?.__typename === "DiscountMinimumSubtotal") {
    return {
      subtotal: {
        greaterThanOrEqualToSubtotal: String(
          min.greaterThanOrEqualToSubtotal?.amount ?? "0",
        ),
      },
    };
  }
  return null;
}

// fields every discount input shares; undefined keys are dropped by JSON
function commonDiscountFields(d) {
  return {
    title: d.title,
    startsAt: d.startsAt,
    endsAt: d.endsAt || null,
    combinesWith: d.combinesWith || undefined,
  };
}

// Code discounts limited to particular customers or segments. Customers and
// segments are separate records on each store, so the discount is limited to
// the SAME customers (matched by email) or segments (matched by name) on this
// store. It is never opened up to everyone (that would hand a private code to
// the public): anyone who can't be matched isn't included, and the log says so.
// Read from `context` (customerSelection is deprecated in 2026-10). The same
// applies to automatic discounts and to discounts limited to markets (matched
// by handle, then name, as the Markets step does): a limit that can't be
// reproduced here skips the discount with the reason
// (lib/discount-context.js).
const ELIGIBILITY = `context {
  __typename
  ... on DiscountCustomers { customers { defaultEmailAddress { emailAddress } } }
  ... on DiscountCustomerSegments { segments { name query } }
  ... on DiscountMarkets { markets(first: 250) { pageInfo { hasNextPage } nodes { name handle primary } } }
}`;
const Q_DISCOUNT_ELIGIBILITY = `#graphql
  query DiscountEligibility($id: ID!) {
    discountNode(id: $id) {
      discount {
        __typename
        ... on DiscountCodeBasic { ${ELIGIBILITY} }
        ... on DiscountCodeFreeShipping { ${ELIGIBILITY} }
        ... on DiscountCodeBxgy { ${ELIGIBILITY} }
        ... on DiscountAutomaticBasic { ${ELIGIBILITY} }
        ... on DiscountAutomaticFreeShipping { ${ELIGIBILITY} }
        ... on DiscountAutomaticBxgy { ${ELIGIBILITY} }
      }
    }
  }`;
// this store's markets, to match a market-limited discount
const Q_TARGET_DISCOUNT_MARKETS = `#graphql
  query TargetDiscountMarkets($cursor: String) {
    markets(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name handle primary } }
    }
  }`;
const Q_TARGET_SEGMENTS = `#graphql
  query TargetSegments($cursor: String) {
    segments(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name } }
    }
  }`;

const M_SEGMENT_CREATE = `#graphql
  mutation SegmentCreate($name: String!, $query: String!) {
    segmentCreate(name: $name, query: $query) {
      segment { id name }
      userErrors { field message }
    }
  }`;

const M_SEGMENT_DELETE = `#graphql
  mutation SegmentDelete($id: ID!) {
    segmentDelete(id: $id) {
      deletedSegmentId
      userErrors { field message }
    }
  }`;

// Segments made for a discount that then wasn't created (skipped, exists,
// failed) are removed again, so a run doesn't leave unused segments behind.
// One that can't be removed stays recorded for Undo, and the log says so.
async function dropUnusedSegments(ctx) {
  const made = ctx._discountSegments || [];
  ctx._discountSegments = null;
  for (const { id, name } of made) {
    if (id === "dry-run-segment") continue;
    try {
      // never remove a segment a discount on this store is limited to
      const users = await segmentStillUsed(ctx.target, id);
      if (users > 0) {
        ctx.onLog(`  ⚠ Segment "${name}" kept: ${users} discount${users === 1 ? " uses" : "s use"} it on this store — Undo removes it once none do`);
        continue;
      }
      ctx._targetSegments?.delete(String(name).trim().toLowerCase());
      const r = await gql(ctx.target, M_SEGMENT_DELETE, { id });
      const errs = r?.segmentDelete?.userErrors;
      if (errs?.length) throw new Error(errText(errs));
      ctx.onLog(`  − Customer segment removed again (its discount wasn't created): ${name}`);
    } catch (err) {
      ctx.onLog(`  ⚠ Segment "${name}" was made for a discount that wasn't created and couldn't be removed (${String(err.message).slice(0, 80)}) — Undo removes it`);
    }
  }
}

// A segment a discount is limited to, made on this store from the source's
// name and filter. A filter naming one store's own records by id (products
// bought, a company…) would mean something else here, so it isn't copied.
async function createSegmentLike(ctx, sg) {
  const name = String(sg?.name || "").trim();
  const query = String(sg?.query || "").trim();
  if (!name || !query) return null;
  if (/\bid\s*:|gid:\/\/|\(\s*\d{6,}/i.test(query)) {
    ctx.onLog(`  ⚠ Segment "${name}" points at the source store's own records — create it here by hand`);
    return null;
  }
  // dry run: report it as the real run would make it (nothing is written)
  if (ctx.dryRun) {
    ctx.onLog(`  • Would create customer segment: ${name}`);
    return "dry-run-segment";
  }
  try {
    const r = await gql(ctx.target, M_SEGMENT_CREATE, { name, query });
    const errs = r?.segmentCreate?.userErrors;
    const id = r?.segmentCreate?.segment?.id || null;
    if (errs?.length || !id) {
      ctx.onLog(`  ⚠ Segment "${name}" not created — ${errText(errs) || "no id returned"}`);
      return null;
    }
    ctx._targetSegments.set(name.toLowerCase(), id);
    ctx.record(id); // for Undo (no quota); removed after the discount that uses it
    ctx._discountSegments?.push({ id, name }); // dropped again if the discount isn't made
    ctx.onLog(`  + Customer segment created: ${name}`);
    return id;
  } catch (err) {
    ctx.onLog(`  ⚠ Segment "${name}" not created — ${String(err.message).slice(0, 100)}`);
    return null;
  }
}

// → { selection, warning } | { skip }
async function customerSelectionFor(ctx, nodeId) {
  let context;
  try {
    const d = await gql(ctx.source, Q_DISCOUNT_ELIGIBILITY, { id: nodeId });
    context = d?.discountNode?.discount?.context;
  } catch (err) {
    return {
      skip: `limited to some buyers, and the source store's list of them can't be read (${String(err.message).slice(0, 80)}) — recreate it by hand`,
    };
  }
  if (context?.__typename === "DiscountMarkets") {
    if (!ctx._targetMarkets) {
      try {
        ctx._targetMarkets = await fetchAll(ctx.target, Q_TARGET_DISCOUNT_MARKETS, "markets");
      } catch (err) {
        return { skip: `limited to some markets, and this store's markets can't be read (${String(err.message).slice(0, 80)})` };
      }
    }
    return marketContextInput(context.markets?.nodes, ctx._targetMarkets, {
      more: !!context.markets?.pageInfo?.hasNextPage,
    });
  }
  if (context?.__typename === "DiscountCustomers") {
    const all = context.customers || [];
    const emails = all.map((c) => c.defaultEmailAddress?.emailAddress).filter(Boolean);
    const ids = [];
    let missing = all.length - emails.length;
    for (const email of emails) {
      const id = await targetCustomerIdByEmail(ctx.target, email);
      if (id) ids.push(id);
      else missing++;
    }
    if (!ids.length) {
      return {
        skip: `limited to ${all.length} specific customer(s), none of whom are on this store yet — copy Customers first, then run Discounts again`,
      };
    }
    return {
      selection: { customers: { add: ids } },
      warning: missing
        ? `limited to specific customers: ${ids.length} found on this store and included, ${missing} not on this store and left out`
        : `limited to the same ${ids.length} customer(s) on this store`,
    };
  }
  if (context?.__typename === "DiscountCustomerSegments") {
    if (!ctx._targetSegments) {
      ctx._targetSegments = new Map();
      try {
        const segs = await fetchAll(ctx.target, Q_TARGET_SEGMENTS, "segments");
        for (const sg of segs) ctx._targetSegments.set(String(sg.name).trim().toLowerCase(), sg.id);
      } catch {
        /* segments not readable: every segment discount is skipped below */
      }
    }
    const names = (context.segments || []).map((sg) => sg.name);
    const ids = [];
    const missingNames = [];
    for (const sg of context.segments || []) {
      const n = sg.name;
      const id =
        ctx._targetSegments.get(String(n).trim().toLowerCase()) ||
        (await createSegmentLike(ctx, sg));
      if (id) ids.push(id);
      else missingNames.push(n);
    }
    if (!ids.length) {
      return {
        skip: `limited to customer segment(s) ${names.map((n) => `"${n}"`).join(", ")}, which aren't on this store — create segments with the same names here, then run Discounts again`,
      };
    }
    return {
      selection: { customerSegments: { add: ids } },
      warning: missingNames.length
        ? `limited to segments: ${ids.length} found by name and included; not on this store: ${missingNames.map((n) => `"${n}"`).join(", ")}`
        : "limited to the segment(s) with the same name on this store",
    };
  }
  return { skip: "limited to some buyers in a way that can't be read — recreate it by hand" };
}

const M_DISCOUNT_CODE_BASIC_CREATE = `#graphql
  mutation CreateCodeDiscount($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

const M_DISCOUNT_AUTO_BASIC_CREATE = `#graphql
  mutation CreateAutoDiscount($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
    discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
      automaticDiscountNode { id }
      userErrors { field message }
    }
  }`;

const M_DISCOUNT_CODE_FREE_SHIPPING_CREATE = `#graphql
  mutation CreateCodeFreeShipping($freeShippingCodeDiscount: DiscountCodeFreeShippingInput!) {
    discountCodeFreeShippingCreate(freeShippingCodeDiscount: $freeShippingCodeDiscount) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

const M_DISCOUNT_AUTO_FREE_SHIPPING_CREATE = `#graphql
  mutation CreateAutoFreeShipping($freeShippingAutomaticDiscount: DiscountAutomaticFreeShippingInput!) {
    discountAutomaticFreeShippingCreate(freeShippingAutomaticDiscount: $freeShippingAutomaticDiscount) {
      automaticDiscountNode { id }
      userErrors { field message }
    }
  }`;

const M_DISCOUNT_CODE_BXGY_CREATE = `#graphql
  mutation CreateCodeBxgy($bxgyCodeDiscount: DiscountCodeBxgyInput!) {
    discountCodeBxgyCreate(bxgyCodeDiscount: $bxgyCodeDiscount) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

const M_DISCOUNT_AUTO_BXGY_CREATE = `#graphql
  mutation CreateAutoBxgy($automaticBxgyDiscount: DiscountAutomaticBxgyInput!) {
    discountAutomaticBxgyCreate(automaticBxgyDiscount: $automaticBxgyDiscount) {
      automaticDiscountNode { id }
      userErrors { field message }
    }
  }`;

// "Buy X" half of a BxGy discount
function bxgyCustomerBuysInput(customerBuys, items) {
  const v = customerBuys?.value;
  if (!v) return null;
  if (v.__typename === "DiscountQuantity" && v.quantity != null) {
    return { value: { quantity: String(v.quantity) }, items };
  }
  if (v.__typename === "DiscountPurchaseAmount" && v.amount != null) {
    return { value: { amount: String(v.amount) }, items };
  }
  return null;
}

// "Get Y" half of a BxGy discount: a percentage (incl. 100% = free) or a
// fixed amount off each item.
function bxgyCustomerGetsInput(customerGets, items) {
  const v = customerGets?.value;
  if (!v) return null;
  if (v.__typename === "DiscountOnQuantity") {
    const effect = bxgyEffectInput(v.effect);
    if (!effect) return null;
    return {
      value: {
        discountOnQuantity: {
          quantity: String(v.quantity?.quantity ?? "1"),
          effect,
        },
      },
      items,
    };
  }
  if (v.__typename === "DiscountPercentage") {
    return { value: { percentage: v.percentage ?? 0 }, items };
  }
  return null;
}

// build the customerGets.value input from a source discount value
function discountValueInput(value) {
  if (!value) return null;
  if (value.__typename === "DiscountPercentage") {
    // Shopify expects a 0–1 fraction for percentage
    return { percentage: value.percentage ?? 0 };
  }
  if (value.__typename === "DiscountAmount") {
    return {
      discountAmount: {
        amount: value.amount?.amount ?? "0",
        appliesOnEachItem: !!value.appliesOnEachItem,
      },
    };
  }
  return null;
}

// Automatic discounts have no code, so nothing stopped a second run from
// creating every one again — and duplicates stack at checkout. Match by title.
const Q_TARGET_AUTOMATIC_TITLES = `#graphql
  query TargetAutoDiscounts($cursor: String) {
    discountNodes(first: 100, after: $cursor, query: "method:automatic") {
      pageInfo { hasNextPage endCursor }
      edges { node { discount {
        __typename
        ... on DiscountAutomaticBasic { title }
        ... on DiscountAutomaticBxgy { title }
        ... on DiscountAutomaticFreeShipping { title }
        ... on DiscountAutomaticApp { title }
      } } }
    }
  }`;

const DISCOUNT_CREATE = {
  DiscountCodeBasic: [M_DISCOUNT_CODE_BASIC_CREATE, "basicCodeDiscount", "discountCodeBasicCreate", "Code discount"],
  DiscountAutomaticBasic: [M_DISCOUNT_AUTO_BASIC_CREATE, "automaticBasicDiscount", "discountAutomaticBasicCreate", "Automatic discount"],
  DiscountCodeFreeShipping: [M_DISCOUNT_CODE_FREE_SHIPPING_CREATE, "freeShippingCodeDiscount", "discountCodeFreeShippingCreate", "Free-shipping code discount"],
  DiscountAutomaticFreeShipping: [M_DISCOUNT_AUTO_FREE_SHIPPING_CREATE, "freeShippingAutomaticDiscount", "discountAutomaticFreeShippingCreate", "Automatic free-shipping discount"],
  DiscountCodeBxgy: [M_DISCOUNT_CODE_BXGY_CREATE, "bxgyCodeDiscount", "discountCodeBxgyCreate", "Buy X Get Y code discount"],
  DiscountAutomaticBxgy: [M_DISCOUNT_AUTO_BXGY_CREATE, "automaticBxgyDiscount", "discountAutomaticBxgyCreate", "Automatic Buy X Get Y discount"],
};

// → { input } ready for the create mutation, or { skip: reason }.
// `code`: the code it is made with (code discounts; chosen, and checked for
// "used up" and "already here", before this runs — so a discount that is
// skipped anyway never creates a customer segment).
// Who can use it, set last (after every other check), since matching a
// segment may create one. DiscountContextInput: exactly one of all /
// customers / customerSegments / markets. A discount limited on the source
// stays limited here, or is skipped — never opened to every buyer (code and
// automatic alike). → { input, warning } | { skip }
async function withBuyerContext(ctx, d, nodeId, input) {
  let warning = null;
  if (isRestrictedContext(d.context)) {
    const sel = await customerSelectionFor(ctx, nodeId);
    if (sel.skip) return { skip: sel.skip };
    input.context = sel.selection;
    warning = sel.warning;
  } else if (d.__typename.startsWith("DiscountCode") || d.context?.__typename) {
    input.context = { all: "ALL" };
  }
  const guard = contextGuard(d.context, input.context);
  if (guard) return { skip: guard };
  return { input, warning };
}

async function buildDiscountInput(ctx, d, nodeId, code = null) {
  const kind = d.__typename;
  const isCode = kind.startsWith("DiscountCode");
  const input = commonDiscountFields(d);

  if (isCode) {
    input.code = code || d.codes?.edges?.[0]?.node?.code || d.title;
    input.appliesOncePerCustomer = !!d.appliesOncePerCustomer;
    if (d.usageLimit != null) input.usageLimit = d.usageLimit;
  }

  if (kind === "DiscountCodeBasic" || kind === "DiscountAutomaticBasic") {
    const value = discountValueInput(d.customerGets?.value);
    if (!value) return { skip: "unsupported value" };
    const items = await discountItemsInput(ctx, d.customerGets?.items);
    if (items.error) return { skip: items.error };
    input.customerGets = { value, items: items.input, ...subscriptionGets(d.customerGets) };
    const cycles = kind === "DiscountCodeBasic" ? d.recurringCycleLimit : d.autoCycleLimit;
    if (cycles != null) input.recurringCycleLimit = cycles;
    const min = minimumRequirementInput(d.minimumRequirement);
    if (min) input.minimumRequirement = min;
    return withBuyerContext(ctx, d, nodeId, input);
  }

  if (kind === "DiscountCodeFreeShipping" || kind === "DiscountAutomaticFreeShipping") {
    const destination = shippingDestinationInput(d.destinationSelection);
    if (!destination) {
      return { skip: "its shipping countries can't be read — recreate it by hand" };
    }
    input.destination = destination;
    const min = minimumRequirementInput(d.minimumRequirement);
    if (min) input.minimumRequirement = min;
    if (d.maximumShippingPrice?.amount != null) {
      input.maximumShippingPrice = String(d.maximumShippingPrice.amount);
    }
    Object.assign(input, subscriptionGets(d));
    const cycles = kind === "DiscountCodeFreeShipping" ? d.shippingCycleLimit : d.autoShippingCycleLimit;
    if (cycles != null) input.recurringCycleLimit = cycles;
    return withBuyerContext(ctx, d, nodeId, input);
  }

  if (kind === "DiscountCodeBxgy" || kind === "DiscountAutomaticBxgy") {
    const buysItems = await discountItemsInput(ctx, d.customerBuys?.items);
    if (buysItems.error) return { skip: buysItems.error };
    const getsItems = await discountItemsInput(ctx, d.customerGets?.items);
    if (getsItems.error) return { skip: getsItems.error };
    const customerBuys = bxgyCustomerBuysInput(d.customerBuys, buysItems.input);
    const customerGets = bxgyCustomerGetsInput(d.customerGets, getsItems.input);
    if (!customerBuys || !customerGets) return { skip: "unsupported Buy X Get Y shape" };
    input.customerBuys = customerBuys;
    input.customerGets = { ...customerGets, ...subscriptionGets(d.customerGets) };
    if (d.usesPerOrderLimit != null) input.usesPerOrderLimit = d.usesPerOrderLimit;
    return withBuyerContext(ctx, d, nodeId, input);
  }

  return { skip: `unsupported type ${kind}` };
}

const Q_DISCOUNT_CODES_PAGE = `#graphql
  query DiscountCodesPage($id: ID!, $cursor: String) {
    codeDiscountNode(id: $id) {
      codeDiscount {
        __typename
        ... on DiscountCodeBasic { codes(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } edges { node { code asyncUsageCount } } } }
        ... on DiscountCodeBxgy { codes(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } edges { node { code asyncUsageCount } } } }
        ... on DiscountCodeFreeShipping { codes(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } edges { node { code asyncUsageCount } } } }
      }
    }
  }`;

// This store's newest codes of a discount (one page, newest first), to see
// whether codes added on the source since the copy are here.
const Q_NEWEST_DISCOUNT_CODES = `#graphql
  query NewestDiscountCodes($id: ID!) {
    codeDiscountNode(id: $id) {
      codeDiscount {
        __typename
        ... on DiscountCodeBasic { codes(first: 250, reverse: true) { edges { node { code } } } }
        ... on DiscountCodeBxgy { codes(first: 250, reverse: true) { edges { node { code } } } }
        ... on DiscountCodeFreeShipping { codes(first: 250, reverse: true) { edges { node { code } } } }
      }
    }
  }`;

// The source's newest codes with their usage (one page, newest first).
const Q_SOURCE_NEWEST_DISCOUNT_CODES = `#graphql
  query SourceNewestDiscountCodes($id: ID!) {
    codeDiscountNode(id: $id) {
      codeDiscount {
        __typename
        ... on DiscountCodeBasic { codes(first: 250, reverse: true) { edges { node { code asyncUsageCount } } } }
        ... on DiscountCodeBxgy { codes(first: 250, reverse: true) { edges { node { code asyncUsageCount } } } }
        ... on DiscountCodeFreeShipping { codes(first: 250, reverse: true) { edges { node { code asyncUsageCount } } } }
      }
    }
  }`;

const Q_TARGET_DISCOUNT_BY_CODE = `#graphql
  query TargetDiscountByCode($code: String!) {
    codeDiscountNodeByCode(code: $code) {
      id
      codeDiscount {
        __typename
        ... on DiscountCodeBasic { title codesCount { count } }
        ... on DiscountCodeBxgy { title codesCount { count } }
        ... on DiscountCodeFreeShipping { title codesCount { count } }
        ... on DiscountCodeApp { title codesCount { count } }
      }
    }
  }`;

// The discount on this store holding one of the source's codes (the one it
// would be made with, its first code, or a few more), so a second copy isn't
// made. → { id, title, codesCount } | null
async function findExistingCodeDiscount(ctx, candidates) {
  for (const code of candidates) {
    const n = (await gql(ctx.target, Q_TARGET_DISCOUNT_BY_CODE, { code }))?.codeDiscountNodeByCode;
    if (n?.id) {
      return { id: n.id, title: n.codeDiscount?.title ?? null, codesCount: n.codeDiscount?.codesCount?.count ?? null };
    }
  }
  return null;
}

// Was this discount made by StoreSync for this store (this run or an earlier
// one)? Only such a discount, or one with the source's title, gets codes added.
async function createdByUs(ctx, gid) {
  if (ctx._createdSet?.has(gid)) return true;
  try {
    return !!(await ctx.isCreatedItem?.(gid));
  } catch {
    return false;
  }
}

const M_DISCOUNT_CODES_ADD = `#graphql
  mutation DiscountCodesAdd($discountId: ID!, $codes: [DiscountRedeemCodeInput!]!) {
    discountRedeemCodeBulkAdd(discountId: $discountId, codes: $codes) {
      bulkCreation { id }
      userErrors { field message }
    }
  }`;

// Every code of a discount (source or target) with its usage.
async function readRedeemCodes(ctx, admin, nodeId) {
  return collectRedeemCodeNodes(async (cursor) => {
    const r = await gql(admin, Q_DISCOUNT_CODES_PAGE, { id: nodeId, cursor });
    await sleep(150);
    return r?.codeDiscountNode?.codeDiscount?.codes;
  });
}

// The source's codes that can still be redeemed (lib/discount-codes.js
// usableCodes), read once per discount and kept for the create and the
// redeem-code copy.
async function sourceUsableCodes(ctx, nodeId, d) {
  ctx._usableCodes ||= new Map();
  if (!ctx._usableCodes.has(nodeId)) {
    const nodes = await readRedeemCodes(ctx, ctx.source, nodeId);
    // capped: the read stopped at MAX_CODES_READ, so codes past it are only
    // seen through the newest page (copyMayLackCodes)
    ctx._usableCodes.set(nodeId, { ...usableCodes(nodes, d.usageLimit), capped: codeReadCapped(nodes.length) });
  }
  return ctx._usableCodes.get(nodeId);
}

// May our copy lack some of the source's usable codes? Its code count is
// compared first; when that looks complete, the source's newest codes are
// compared with one page of the copy's newest codes, so codes added on the
// source since are found without paging every code (lib/discount-context.js).
// A page that can't be read counts as "may lack".
// → { mayLack, countShort, newest, targetNewest, missingNewest }
//   countShort: the copy holds fewer codes than the source can redeem (or its
//   count is unknown), so its codes must be read in full;
//   newest: the source's newest page [{ code, usable }] (null if not read),
//   which holds codes past the full read's cap on a huge discount;
//   targetNewest: the copy's newest page [code] (null if not read);
//   missingNewest: source newest usable codes not on that page.
async function copyMayLackCodes(ctx, sourceNodeId, targetNodeId, d, targetCount) {
  const { codes } = await sourceUsableCodes(ctx, sourceNodeId, d);
  const countShort = codesNeedChecking(targetCount, codes.length);
  try {
    // the source's newest page read directly (reverse: true), not the tail of
    // the full list, which stops at its page cap on huge code sets
    const s = await gql(ctx.source, Q_SOURCE_NEWEST_DISCOUNT_CODES, { id: sourceNodeId });
    const newest = newestFromReversedPage(s?.codeDiscountNode?.codeDiscount?.codes?.edges, d.usageLimit);
    const r = await gql(ctx.target, Q_NEWEST_DISCOUNT_CODES, { id: targetNodeId });
    const targetNewest = (r?.codeDiscountNode?.codeDiscount?.codes?.edges || []).map((e) => e?.node?.code).filter(Boolean);
    const missingNewest = newCodesMissing(newest, targetNewest);
    return {
      mayLack: codesNeedChecking(targetCount, codes.length, missingNewest),
      countShort,
      newest,
      targetNewest,
      missingNewest,
    };
  } catch {
    return { mayLack: true, countShort: true, newest: null, targetNewest: null, missingNewest: null };
  }
}

// A code discount with many codes (bulk-generated single-use codes) is made
// with its first usable code; the rest are added here, 250 per call. Codes
// already used up on the source are left out. Shopify adds them in the
// background, so the admin may take a moment to show them all. On a later
// sync (our copy already here, see topUpAllowed) only the codes it lacks are
// added, and only when its code count differs from the source's; the codes
// added are listed in the log.
const CODES_LOGGED = 100;
function logAddedCodes(ctx, title, codes) {
  if (!codes.length) return;
  const shown = codes.slice(0, CODES_LOGGED).join(", ");
  const more = codes.length > CODES_LOGGED ? ` …and ${codes.length - CODES_LOGGED} more` : "";
  ctx.onLog(`  ↳ ${title}: codes added — ${shown}${more}`);
}

async function copyRedeemCodes(ctx, sourceNodeId, targetNodeId, d, primary, { existing = false, targetCount = null } = {}) {
  try {
    const { codes, used, capped } = await sourceUsableCodes(ctx, sourceNodeId, d);
    let batches;
    let newestOnly = false;
    if (existing) {
      const check = await copyMayLackCodes(ctx, sourceNodeId, targetNodeId, d, targetCount);
      if (!check.mayLack) return 0;
      if (!check.countShort && check.missingNewest?.length) {
        // the copy holds enough codes and only the source's newest codes are
        // missing: add those, without paging every code of the copy
        newestOnly = true;
        batches = missingCodeBatches(check.missingNewest, check.targetNewest);
      } else {
        const have = (await readRedeemCodes(ctx, ctx.target, targetNodeId)).map((n) => n.code);
        // the source's newest page too: on a discount past the read cap its
        // newest codes aren't in `codes`
        batches = topUpCodeBatches(codes, check.newest, have, check.targetNewest);
      }
    } else {
      batches = missingCodeBatches(codes, [primary]);
    }
    // (only reached in a sync — topUpAllowed — never in a dry run)
    if (existing && !batches.length) {
      if (capped) {
        ctx.onLog(`  ↪︎ ${d.title}: more than ${MAX_CODES_READ.toLocaleString("en-US")} codes — the oldest ${MAX_CODES_READ.toLocaleString("en-US")} and the newest were compared, none missing`);
      }
      return 0;
    }
    let added = 0;
    const addedCodes = [];
    for (const batch of batches) {
      const r = await gql(ctx.target, M_DISCOUNT_CODES_ADD, { discountId: targetNodeId, codes: batch });
      const errs = r?.discountRedeemCodeBulkAdd?.userErrors;
      if (errs?.length) {
        ctx.onLog(`  ⚠ ${d.title}: some codes not added — ${errText(errs)}`);
      } else {
        added += batch.length;
        addedCodes.push(...batch.map((c) => c.code));
      }
      await sleep(250);
    }
    if (existing) {
      const sent = batches.reduce((n, b) => n + b.length, 0);
      const why = newestOnly ? "codes added on the source since the last copy" : "it was only partly copied before";
      ctx.onLog(`  + ${added} of ${sent} missing code${sent === 1 ? "" : "s"} added to ${d.title} (${why})`);
      if (capped) {
        ctx.onLog(`  ↪︎ ${d.title}: more than ${MAX_CODES_READ.toLocaleString("en-US")} codes — only the oldest ${MAX_CODES_READ.toLocaleString("en-US")} and the newest 250 are compared, so codes between them may still be missing`);
      }
      logAddedCodes(ctx, d.title, addedCodes);
    } else {
      ctx.onLog(`  + ${added} more code${added === 1 ? "" : "s"} added to ${d.title} (${added + 1} of ${d.codesCount.count}); usage counts start at zero`);
    }
    if (used) {
      ctx.onLog(`  ↪︎ ${d.title}: ${used} code${used === 1 ? "" : "s"} already used up on the source store (${d.usageLimit} use${d.usageLimit === 1 ? "" : "s"} each) left out`);
    }
    return added;
  } catch (err) {
    ctx.onLog(
      existing
        ? `  ⚠ ${d.title}: missing codes not checked — ${String(err.message).slice(0, 100)}`
        : `  ⚠ ${d.title}: only its first code was copied — ${String(err.message).slice(0, 100)}`,
    );
    return 0;
  }
}

async function migrateDiscounts(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  const nodes = await fetchAll(source, Q_DISCOUNTS, "discountNodes", {}, (n) =>
    onLog(`Fetched ${n} discounts…`),
  );
  onLog(`Total ${nodes.length} discounts found. Importing…`);

  // titles of the automatic discounts this store had BEFORE the run (lib/
  // discount-dedupe.js): two source discounts may share a title. null when
  // they can't be listed — automatic discounts are then not copied, or each
  // re-run would make another copy.
  let autoTitles = new Set();
  let autoTitlesNow = autoTitles; // after a restart: with the ones made before it
  try {
    const existing = await fetchAll(target, Q_TARGET_AUTOMATIC_TITLES, "discountNodes");
    for (const n of existing) if (n.discount?.title) autoTitles.add(n.discount.title);
    if (ctx.notes.autoTitles) autoTitles = new Set(ctx.notes.autoTitles);
    else ctx.note("autoTitles", [...autoTitles]);
  } catch (err) {
    autoTitles = null;
    onLog(`⚠ Couldn't list this store's automatic discounts, so none are copied this time (to avoid duplicates) — ${String(err.message).slice(0, 100)}`);
  }

  for (const n of nodes) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping discounts.");
      break;
    }
    if (!(await ctx.next(n.id, n.discount?.title))) continue;
    const d = n.discount;
    const kind = d?.__typename;
    const spec = DISCOUNT_CREATE[kind];
    if (!spec) {
      counters.skipped++;
      onLog(`↪︎ Skipped (unsupported type ${kind || "unknown"})`);
      continue;
    }
    const autoDecision = kind.startsWith("DiscountAutomatic") ? automaticDiscountDecision(autoTitles && ctx.inDoubt() ? autoTitlesNow : autoTitles, d.title) : "create";
    if (autoDecision === "skip") {
      counters.skipped++;
      onLog(`↪︎ Skipped (exists): ${d.title}`);
      continue;
    }
    if (autoDecision === "unknown") {
      counters.failed++;
      onLog(`✕ Not copied: ${d.title} — this store's automatic discounts couldn't be checked`);
      continue;
    }
    const [mutation, argName, root, label] = spec;
    // segments made while building this discount (createSegmentLike); removed
    // again below when the discount isn't created
    ctx._discountSegments = [];
    let made = false;
    // set right before the first create call goes out: a throw after it
    // (timeout, lost connection, a retry loop giving up) may hide a discount
    // that was made, so its segments are kept rather than removed
    let createSent = false;
    let threw = false;
    try {
      // "used up" and "already here" are checked first, so a discount that is
      // skipped anyway never creates a segment; then the input is built, so a
      // dry run reports exactly what a real run would do
      let code = null;
      const multiCode = kind.startsWith("DiscountCode") && (d.codesCount?.count || 0) > 1;
      if (kind.startsWith("DiscountCode")) {
        const first = d.codes?.edges?.[0]?.node;
        // a single code already used up on the source must not become usable here
        if (!multiCode && first && usableCodes([first], d.usageLimit).used) {
          counters.skipped++;
          onLog(`↪︎ Skipped: ${d.title} — its code has been used ${first.asyncUsageCount} of ${d.usageLimit} time(s) on the source store`);
          continue;
        }
        code = first?.code || d.title;
        let usable = [];
        if (multiCode) {
          // made with its first code that can still be redeemed
          const u = await sourceUsableCodes(ctx, n.id, d);
          if (!u.codes.length) {
            counters.skipped++;
            onLog(`↪︎ Skipped: ${d.title} — all ${u.used} of its codes are used up on the source store`);
            continue;
          }
          usable = u.codes;
          code = u.codes[0];
        }
        const found = await findExistingCodeDiscount(ctx, existingCodeCandidates(code, first?.code, usable));
        if (found) {
          let added = 0;
          if (multiCode) {
            const ours = await createdByUs(ctx, found.id);
            // (one this run was still adding codes to when the server restarted
            // is finished in a copy as well)
            if (topUpAllowed({ mode: ctx.inDoubt() && ours ? "sync" : ctx.mode, createdByUs: ours, existingTitle: found.title, sourceTitle: d.title })) {
              // a copy whose codes were only partly copied gets the rest
              added = await copyRedeemCodes(ctx, n.id, found.id, d, code, { existing: true, targetCount: found.codesCount });
            } else if (ctx.mode === "sync") {
              onLog(`  ↪︎ ${d.title}: the discount holding its code on this store${found.title ? ` ("${found.title}")` : ""} isn't StoreSync's copy, so no codes were added to it`);
            } else if (
              topUpAllowed({ mode: "sync", createdByUs: ours, existingTitle: found.title, sourceTitle: d.title }) &&
              (await copyMayLackCodes(ctx, n.id, found.id, d, found.codesCount)).mayLack
            ) {
              // a copy or dry run never tops codes up; say what a sync would do
              onLog(`  ↪︎ ${d.title}: this store's copy (${found.codesCount ?? "?"} codes) may lack some of the source's ${usable.length} usable codes — codes are only topped up by a sync`);
            }
          }
          if (added) counters.updated++;
          else counters.skipped++;
          onLog(`↪︎ Skipped (exists): ${d.title}`);
          continue;
        }
      }
      // out of quota: stop here, before building can create a segment
      if (!ctx.dryRun && !ctx.canCreate()) {
        ctx.notCreated(d.title);
        continue;
      }
      const built = await buildDiscountInput(ctx, d, n.id, code);
      if (built.skip) {
        counters.skipped++;
        onLog(`↪︎ Skipped: ${d.title} — ${built.skip}`);
        continue;
      }
      if (!ctx.canCreate()) {
        ctx.notCreated(d.title);
        continue;
      }
      createSent = true;
      let data = await gql(target, mutation, { [argName]: built.input });
      let errs = data?.[root]?.userErrors;
      // a store without subscriptions may refuse the subscription settings:
      // retried only in ways that can't widen who the discount applies to
      // (lib/discount-context.js subscriptionRetryInputs), and the log says so
      if (errs?.length && /subscription|recurring|selling plan/i.test(errText(errs))) {
        const retry = subscriptionRetryInputs(built.input);
        if (retry.skip) {
          counters.skipped++;
          onLog(`↪︎ Skipped: ${d.title} — ${retry.skip}`);
          continue;
        }
        for (const [i, input] of retry.inputs.entries()) {
          data = await gql(target, mutation, { [argName]: input });
          errs = data?.[root]?.userErrors;
          if (!errs?.length) {
            built.warning = [built.warning, retry.warnings[i]].filter(Boolean).join("; ");
            break;
          }
          if (!/subscription|recurring|selling plan/i.test(errText(errs))) break;
        }
      }
      if (errs?.length && /taken|already|unique/i.test(errText(errs))) {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${d.title}`);
      } else if (errs?.length) {
        counters.failed++;
        onLog(`✕ Failed: ${d.title} — ${errText(errs)}`);
      } else {
        made = true;
        counters.created++;
        consume(data?.[root]?.codeDiscountNode?.id || data?.[root]?.automaticDiscountNode?.id);
        onLog(`✓ ${label}: ${d.title}`);
        if (built.warning) onLog(`  ⚠ ${d.title}: ${built.warning}`);
        const newId = data?.[root]?.codeDiscountNode?.id;
        if (newId && multiCode) {
          await copyRedeemCodes(ctx, n.id, newId, d, built.input.code);
        }
      }
    } catch (err) {
      threw = true;
      counters.failed++;
      onLog(
        `✕ Discount error: ${d?.title || "?"} — ${String(err.message).slice(0, 120)}`,
      );
    } finally {
      const fate = segmentFate({ made, createSent, threw, segments: ctx._discountSegments?.length || 0 });
      if (fate === "drop") await dropUnusedSegments(ctx);
      else if (fate === "keep") {
        for (const { name } of ctx._discountSegments) {
          onLog(`  ⚠ Segment "${name}" kept: no answer came back for ${d?.title || "its discount"}, which may have been created — check Discounts; Undo removes the segment once no discount uses it`);
        }
      }
      ctx._discountSegments = null;
    }
    await sleep(220);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  GIFT CARDS
//
//  Shopify never shows an app a gift card's full code (only its last four
//  characters), so a card can't be copied with its code. Each enabled,
//  unexpired card with money left becomes a NEW card on this store worth its
//  current balance, with the same expiry, note and customer (matched by email).
//  Shopify gives the new card a new code; the log shows the last four
//  characters of old and new so the merchant can tell customers. No email is
//  sent to anyone. The source card stays active on the old store, so the log
//  reminds the merchant to deactivate it there to stop it being spent twice.
// ═════════════════════════════════════════════════════════════════════════════
const Q_GIFT_CARDS = `#graphql
  query GiftCards($cursor: String) {
    giftCards(first: 50, after: $cursor, query: "status:enabled") {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id lastCharacters enabled expiresOn note
        balance { amount currencyCode }
        customer { defaultEmailAddress { emailAddress } }
      } }
    }
  }`;

const Q_TARGET_GIFT_CARD_NOTES = `#graphql
  query TargetGiftCards($cursor: String) {
    giftCards(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id note } }
    }
  }`;

const M_GIFT_CARD_CREATE = `#graphql
  mutation CreateGiftCard($input: GiftCardCreateInput!) {
    giftCardCreate(input: $input) {
      giftCard { id lastCharacters }
      userErrors { field message code }
    }
  }`;


// this store's currency: the one already read for the run, else read (twice)
async function targetCurrencyCode(ctx) {
  if (ctx._currencies?.target) return ctx._currencies.target;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const code = (await gql(ctx.target, Q_SHOP_UNITS))?.shop?.currencyCode;
      if (code) return code;
    } catch {
      /* tried again below */
    }
    await sleep(1000);
  }
  return null;
}

async function migrateGiftCards(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  let cards;
  let copied;
  const cardsHere = new Set();
  try {
    cards = await fetchAll(source, Q_GIFT_CARDS, "giftCards", {}, (n) => onLog(`Fetched ${n} gift cards…`));
    copied = new Set();
    for (const g of await fetchAll(target, Q_TARGET_GIFT_CARD_NOTES, "giftCards")) {
      // Every marker counts: old notes put ours after the text, and chained
      // copies (A -> B -> C) carry the earlier card's marker as well.
      // Disabled cards are read too, so a copy the merchant deactivated is
      // never issued again; a copy Undo deactivated had its markers changed
      // (undo.server.js, lib/gift-card-note.js undoneGiftCardNote), so its
      // source card is copied again.
      for (const m of giftCardMarks(g.note)) copied.add(m);
      cardsHere.add(String(g.id).split("/").pop());
    }
  } catch (err) {
    if (NEEDS_PERMISSION.test(err.message)) {
      onLog("⚠ Gift cards can't be copied yet — open ZS Store Sync & Backup on both stores to approve the gift card permission.");
      return;
    }
    throw err;
  }
  onLog(`Total ${cards.length} active gift cards found. Copying the ones with a balance…`);
  const cur = await currencyDiffers(ctx);
  if (cur) {
    onLog(`⚠ Gift card balances are copied as the same number in ${cur.target} (the source store uses ${cur.source}). Check the amounts after the run.`);
  }
  onLog("Each copy gets a NEW code: Shopify never lets an app read or reuse a gift card's code. Send customers their new codes.");
  const today = new Date().toISOString().slice(0, 10);
  let made = 0;

  for (const g of cards) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping gift cards.");
      break;
    }
    if (!(await ctx.next(g.id, `gift card …${g.lastCharacters}`))) continue;
    const sid = String(g.id).split("/").pop();
    const label = `gift card …${g.lastCharacters}`;
    const amount = Number(g.balance?.amount || 0);
    if (!g.enabled || !(amount > 0)) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${label} — no balance left`);
      continue;
    }
    if (g.expiresOn && g.expiresOn < today) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${label} — expired on ${g.expiresOn}`);
      continue;
    }
    // a card that is itself a copy of one of this store's cards: copying it
    // back would hand out the same money a second time
    if (giftCardMarks(g.note).some((m) => cardsHere.has(m))) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${label} — it is a copy of a gift card this store already has`);
      continue;
    }
    if (copied.has(sid)) {
      counters.skipped++;
      onLog(`↪︎ Skipped (already copied): ${label}`);
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`${label} (${g.balance.amount} ${g.balance.currencyCode})`);
      continue;
    }
    // GiftCardCreateInput has no initialValue (2026-10): initialAmount in this
    // store's own currency. Unknown currency → the step stops (every card
    // would fail), rather than guessing one.
    if (!ctx._targetCurrency) ctx._targetCurrency = await targetCurrencyCode(ctx);
    if (!ctx._targetCurrency) {
      throw new Error("couldn't read this store's currency, so no gift cards were copied — run it again");
    }
    const input = {
      initialAmount: { amount: String(g.balance.amount), currencyCode: ctx._targetCurrency },
      note: giftCardNote(sid, g.lastCharacters, g.note),
    };
    if (g.expiresOn) input.expiresOn = g.expiresOn;
    const email = g.customer?.defaultEmailAddress?.emailAddress;
    let customerNote = "";
    if (email) {
      try {
        const cid = await targetCustomerIdByEmail(target, email);
        if (cid) input.customerId = cid;
        else customerNote = " (its customer isn't on this store yet — copy Customers first to link it)";
      } catch {
        customerNote = " (customer not linked)";
      }
    }
    try {
      const d = await gql(target, M_GIFT_CARD_CREATE, { input });
      const errs = d?.giftCardCreate?.userErrors;
      if (errs?.length) {
        counters.failed++;
        onLog(`✕ Failed: ${label} — ${errText(errs)}`);
      } else {
        const card = d?.giftCardCreate?.giftCard;
        counters.created++;
        made++;
        consume(card?.id);
        onLog(`✓ Gift card …${g.lastCharacters} → new card …${card?.lastCharacters} worth ${amount.toFixed(2)} ${g.balance.currencyCode}${customerNote}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Error: ${label} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(200);
  }
  if (made) {
    onLog(
      `⚠ ${made} gift card(s) now have new codes on this store (Shopify doesn't let apps copy the original codes). Send customers their new codes from Products › Gift cards here, and deactivate the old cards on the source store so the balance can't be spent twice.`,
    );
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  STORE POLICIES
//  Refund, privacy, terms of service, terms of sale, shipping, contact, legal
//  notice and cancellation policies. Migrate fills only policies this store
//  hasn't written yet; sync replaces them.
// ═════════════════════════════════════════════════════════════════════════════
const Q_SHOP_POLICIES = `#graphql
  query ShopPolicies { shop { shopPolicies { id type title body } } }`;

const M_SHOP_POLICY_UPDATE = `#graphql
  mutation UpdatePolicy($shopPolicy: ShopPolicyInput!) {
    shopPolicyUpdate(shopPolicy: $shopPolicy) {
      shopPolicy { id type }
      userErrors { field message }
    }
  }`;

async function migratePolicies(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  let src;
  let tgt;
  try {
    src = (await gql(source, Q_SHOP_POLICIES))?.shop?.shopPolicies || [];
    tgt = (await gql(target, Q_SHOP_POLICIES))?.shop?.shopPolicies || [];
  } catch (err) {
    if (NEEDS_PERMISSION.test(err.message)) {
      onLog("⚠ Store policies can't be copied yet — open ZS Store Sync & Backup on both stores to approve the policies permission.");
      return;
    }
    throw err;
  }
  const have = new Map(tgt.map((p) => [p.type, p.body || ""]));
  const tgtIds = new Map(tgt.map((p) => [p.type, p.id]));
  for (const p of src) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping policies.");
      break;
    }
    if (!(await ctx.next(p.type, p.title || p.type))) continue;
    const label = p.title || p.type;
    if (!String(p.body || "").trim()) {
      counters.skipped++;
      continue;
    }
    const existing = have.get(p.type) || "";
    if (existing.trim()) {
      if (ctx.mode !== "sync") {
        counters.skipped++;
        onLog(`↪︎ Skipped (exists): ${label}`);
        continue;
      }
      if (existing === p.body) {
        counters.skipped++;
        continue;
      }
    } else if (!ctx.canCreate()) {
      ctx.notCreated(label);
      continue;
    }
    if (ctx.dryRun) {
      counters.skipped++;
      continue;
    }
    if (
      ctx.backup && existing.trim() && tgtIds.get(p.type) &&
      !(await ctx.backup.raw("policy", tgtIds.get(p.type), label, { type: p.type, body: existing }))
    ) {
      continue;
    }
    try {
      const d = await gql(target, M_SHOP_POLICY_UPDATE, { shopPolicy: { type: p.type, body: p.body } });
      const errs = d?.shopPolicyUpdate?.userErrors;
      if (errs?.length) {
        counters.failed++;
        onLog(`✕ Failed: ${label} — ${errText(errs)}`);
      } else if (existing.trim()) {
        counters.updated++;
        onLog(`↻ Updated: ${label}`);
      } else {
        counters.created++;
        // recorded with its type, so Undo can empty the policy it filled
        const pid = d?.shopPolicyUpdate?.shopPolicy?.id;
        consume(pid ? policyUndoGid(pid, p.type) : null);
        onLog(`✓ ${label}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Error: ${label} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(200);
  }
  onLog("  Store names, emails and addresses inside policy text are copied as written — check them on this store.");
}

// ═════════════════════════════════════════════════════════════════════════════
//  THEME (live theme of the source → an UNPUBLISHED theme on this store)
//
//  Theme Store theme: the same theme must already be on this store; it is
//  duplicated and only the customizations are written into the duplicate.
//  Custom theme: copied whole as a new unpublished theme, after the merchant
//  confirmed they own it or have a licence (ctx.options.themeLicence).
//  Every write needs Shopify's write_themes exemption; until it is granted the
//  run says it is waiting for approval and points at the step-by-step guide.
//  Undo deletes the created theme.
// ═════════════════════════════════════════════════════════════════════════════
const Q_THEMES = `#graphql
  query Themes {
    themes(first: 50) { nodes { id name role themeStoreId processing processingFailed } }
  }`;

const Q_THEME_FILES = `#graphql
  query ThemeFiles($id: ID!, $cursor: String) {
    theme(id: $id) {
      files(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          filename size
          body {
            __typename
            ... on OnlineStoreThemeFileBodyText { content }
            ... on OnlineStoreThemeFileBodyBase64 { contentBase64 }
            ... on OnlineStoreThemeFileBodyUrl { url }
          }
        }
      }
    }
  }`;

const M_STAGED_UPLOAD = `#graphql
  mutation StageThemeZip($input: [StagedUploadInput!]!) {
    stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } }
      userErrors { field message }
    }
  }`;

const M_THEME_CREATE = `#graphql
  mutation ThemeCreate($source: URL!, $name: String!) {
    themeCreate(source: $source, name: $name, role: UNPUBLISHED) {
      theme { id name }
      userErrors { field message code }
    }
  }`;

const M_THEME_DUPLICATE = `#graphql
  mutation ThemeDuplicate($id: ID!, $name: String) {
    themeDuplicate(id: $id, name: $name) {
      newTheme { id name }
      userErrors { field message code }
    }
  }`;

const M_THEME_FILES_UPSERT = `#graphql
  mutation ThemeFilesUpsert($themeId: ID!, $files: [OnlineStoreThemeFilesUpsertFileInput!]!) {
    themeFilesUpsert(themeId: $themeId, files: $files) {
      upsertedThemeFiles { filename }
      userErrors { field filename message code }
    }
  }`;

const Q_THEME_STATUS = `#graphql
  query ThemeStatus($id: ID!) { theme(id: $id) { id processing processingFailed } }`;

const Q_TARGET_MENU_HANDLES = `#graphql
  query MenuHandles { menus(first: 250) { nodes { handle } } }`;
const Q_TARGET_BLOG_BY_HANDLE = `#graphql
  query BlogByHandle($q: String!) { blogs(first: 1, query: $q) { nodes { handle } } }`;

const THEME_WAITING =
  "⏳ Theme copy is waiting for Shopify to approve ZS Store Sync & Backup's theme permission (write_themes). Nothing was changed. Until then, copy the theme with Shopify's own download and upload — see Copy your theme in the app menu.";

async function readThemeFiles(admin, themeId, onLog) {
  const files = [];
  let cursor = null;
  for (let page = 0; page < 1000; page++) {
    const d = await gql(admin, Q_THEME_FILES, { id: themeId, cursor });
    const conn = d?.theme?.files;
    files.push(...(conn?.nodes || []));
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    if (!cursor) break;
    if (page % 5 === 4) onLog(`Read ${files.length} theme files…`);
    await sleep(200);
  }
  return files;
}

async function fileBytes(f) {
  const b = f.body || {};
  if (b.__typename === "OnlineStoreThemeFileBodyText") return Buffer.from(b.content || "", "utf8");
  if (b.__typename === "OnlineStoreThemeFileBodyBase64") return Buffer.from(b.contentBase64 || "", "base64");
  if (b.__typename === "OnlineStoreThemeFileBodyUrl" && b.url) {
    const res = await fetch(b.url);
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
  return null;
}

// Do the products, collections, pages, blogs, menus and images the theme
// points at exist here? Missing ones are listed (the editor shows them blank).
async function checkThemeReferences(ctx, texts) {
  const refs = new Map();
  const apps = new Set();
  for (const t of texts) {
    for (const r of themeReferences(t)) {
      // every store has the built-in "all" collection
      if (r.kind === "collections" && r.handle === "all") continue;
      refs.set(`${r.kind}/${r.handle}`, r);
    }
    for (const a of appBlockHandles(t)) apps.add(a);
  }
  const missing = [];
  let menus = null;
  let files = null;
  for (const r of refs.values()) {
    try {
      let ok = true;
      if (r.kind === "products") ok = !!(await gql(ctx.target, Q_TARGET_PRODUCT_ID_BY_HANDLE, { handle: r.handle }))?.productByHandle;
      else if (r.kind === "collections") ok = !!(await gql(ctx.target, Q_TARGET_COLLECTION_BY_HANDLE, { handle: r.handle }))?.collectionByHandle;
      else if (r.kind === "pages") ok = (await getTargetPageIndex(ctx)).has(r.handle);
      else if (r.kind === "blogs") ok = !!(await gql(ctx.target, Q_TARGET_BLOG_BY_HANDLE, { q: `handle:${qv(r.handle)}` }))?.blogs?.nodes?.length;
      else if (r.kind === "linklists") {
        if (!menus) menus = new Set(((await gql(ctx.target, Q_TARGET_MENU_HANDLES))?.menus?.nodes || []).map((m) => m.handle));
        ok = menus.has(r.handle);
      } else if (r.kind === "shop_images") {
        if (!files) files = await getTargetFileIndex(ctx);
        ok = files.has(r.handle);
      }
      if (!ok) missing.push(`${r.kind.replace("linklists", "menu").replace("shop_images", "image")} "${r.handle}"`);
    } catch {
      /* a failed check is not a missing item */
    }
  }
  if (missing.length) {
    ctx.onLog(
      `  ⚠ The theme points at ${missing.length} thing(s) not on this store yet: ${missing.slice(0, 15).join(", ")}${missing.length > 15 ? "…" : ""}. Copy them (Files, Products, Collections, Pages, Blog posts, Menus) and they'll show up, or re-pick them in the theme editor.`,
    );
  } else if (refs.size) {
    ctx.onLog(`  ✓ All ${refs.size} products, collections, pages, menus and images the theme points at are on this store.`);
  }
  if (apps.size) {
    ctx.onLog(`  ⚠ Blocks from these apps only show once the same app is installed here: ${[...apps].join(", ")}.`);
  }
}

async function waitForTheme(ctx, themeId) {
  for (let i = 0; i < 40; i++) {
    const d = await gql(ctx.target, Q_THEME_STATUS, { id: themeId });
    if (d?.theme?.processingFailed) return "failed";
    if (d?.theme && !d.theme.processing) return "ready";
    await sleep(3000);
  }
  return "slow";
}

const M_THEME_DELETE = `#graphql
  mutation ThemeDelete($id: ID!) {
    themeDelete(id: $id) {
      deletedThemeId
      userErrors { field message }
    }
  }`;

// true when the theme is gone
async function deleteTheme(ctx, themeId) {
  try {
    const d = await gql(ctx.target, M_THEME_DELETE, { id: themeId });
    return !d?.themeDelete?.userErrors?.length && !!d?.themeDelete?.deletedThemeId;
  } catch {
    return false;
  }
}

async function upsertThemeFiles(ctx, themeId, files) {
  let written = 0;
  for (const batch of chunk(files, THEME_LIMITS.upsertBatch)) {
    const d = await gql(ctx.target, M_THEME_FILES_UPSERT, { themeId, files: batch });
    const errs = d?.themeFilesUpsert?.userErrors || [];
    if (errs.length) {
      const text = errs.map((e) => `${e.filename || ""} ${e.message}`.trim()).join(" | ").slice(0, 300);
      if (isThemeApprovalError(text)) throw new Error(text);
      ctx.onLog(`  ⚠ Some theme files weren't written: ${text}`);
    }
    written += d?.themeFilesUpsert?.upsertedThemeFiles?.length || 0;
    await sleep(500);
  }
  return written;
}

// The copy this run was making when the server restarted, if it was made: of
// that name, and not one of those that were here before.
async function themeFromBefore(ctx, themes, name) {
  const same = themes.filter((t) => t.name === name && t.role !== "MAIN");
  const before = ctx.notes.themes;
  if (ctx.inDoubt() && before) return same.find((t) => !before.includes(t.id)) || null;
  ctx.note("themes", same.map((t) => t.id));
  return null;
}

async function migrateTheme(ctx) {
  const { source, target, onLog, counters, consume } = ctx;
  if (!(await ctx.next("theme", "The theme"))) return;
  const srcThemes = (await gql(source, Q_THEMES))?.themes?.nodes || [];
  const live = srcThemes.find((t) => t.role === "MAIN");
  if (!live) {
    counters.skipped++;
    onLog("↪︎ The source store has no published theme to copy.");
    return;
  }
  onLog(`Source theme: ${live.name}${live.themeStoreId ? " (from the Shopify Theme Store)" : " (custom theme)"}`);
  if (!ctx.canCreate()) {
    ctx.notCreated(`theme ${live.name}`);
    return;
  }

  const allFiles = await readThemeFiles(source, live.id, onLog);
  onLog(`Read ${allFiles.length} theme files.`);
  const isStore = live.themeStoreId != null;
  const wanted = isStore ? allFiles.filter((f) => isCustomizationFile(f.filename)) : allFiles;

  const skipped = [];
  const prepared = [];
  let zipBytes = 0;
  for (const f of wanted) {
    const why = fileTooBig(f.filename, f.size);
    if (why) {
      skipped.push(`${f.filename} (${why})`);
      continue;
    }
    try {
      const data = await fileBytes(f);
      if (!data) {
        skipped.push(`${f.filename} (no content)`);
        continue;
      }
      if (!isStore && zipBytes + data.length > THEME_LIMITS.zipBytes * 0.95) {
        skipped.push(`${f.filename} (the theme is over Shopify's 50 MB upload limit)`);
        continue;
      }
      zipBytes += data.length;
      prepared.push({ name: f.filename, data });
    } catch (err) {
      skipped.push(`${f.filename} (${String(err.message).slice(0, 60)})`);
    }
  }
  if (skipped.length) {
    onLog(`  ⚠ ${skipped.length} theme file(s) not copied: ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? "…" : ""}`);
  }
  const texts = prepared.filter((f) => f.name.endsWith(".json")).map((f) => f.data.toString("utf8"));
  await checkThemeReferences(ctx, texts);
  if (ctx.dryRun) {
    counters.created++;
    onLog(`• Would create an unpublished copy of ${live.name} with ${prepared.length} files`);
    return;
  }

  try {
    let newTheme;
    if (isStore) {
      const tgtThemes = (await gql(target, Q_THEMES))?.themes?.nodes || [];
      const same = tgtThemes.find((t) => t.themeStoreId === live.themeStoreId && t.role !== "MAIN") ||
        tgtThemes.find((t) => t.themeStoreId === live.themeStoreId);
      if (!same) {
        counters.skipped++;
        onLog(
          `↪︎ ${live.name} is a Theme Store theme, licensed to one store. Add ${live.name} to this store from the Theme Store first (buy it if it's a paid theme), then run Theme again: your customizations are then copied onto it.`,
        );
        return;
      }
      newTheme = await themeFromBefore(ctx, tgtThemes, copyName(live.name));
      if (!newTheme) {
        const d = await gql(target, M_THEME_DUPLICATE, { id: same.id, name: copyName(live.name) });
        const errs = d?.themeDuplicate?.userErrors || [];
        if (errs.length) throw new Error(errText(errs));
        newTheme = d?.themeDuplicate?.newTheme;
      }
      if (!newTheme?.id) throw new Error("Shopify didn't return the new theme");
      let written;
      try {
        await waitForTheme(ctx, newTheme.id);
        written = await upsertThemeFiles(
          ctx,
          newTheme.id,
          prepared.map((f) => ({ filename: f.name, body: { type: "BASE64", value: f.data.toString("base64") } })),
        );
      } catch (err) {
        // theme files can't be written yet (write_themes approval): the
        // untouched copy is removed and not billed, so "Nothing was changed"
        // holds and each retry doesn't leave another copy behind
        if (isThemeApprovalError(err.message) && (await deleteTheme(ctx, newTheme.id))) throw err;
        consume(newTheme.id); // left on the store: Undo removes it
        if (isThemeApprovalError(err.message)) {
          onLog(`  ⚠ An unpublished copy ${newTheme.name} was left in Online Store › Themes — Undo removes it.`);
        }
        throw err;
      }
      consume(newTheme.id);
      counters.created++;
      onLog(`✓ Theme: ${newTheme.name} — a copy of this store's ${same.name} with your ${written} customized templates and settings. It's unpublished: preview it in Online Store › Themes.`);
    } else {
      if (!ctx.options?.themeLicence) {
        counters.skipped++;
        onLog("↪︎ Theme not copied: confirm you own this custom theme or have a licence for this store (Copy your theme page), then run it again.");
        return;
      }
      newTheme = await themeFromBefore(ctx, (await gql(target, Q_THEMES))?.themes?.nodes || [], copyName(live.name));
      const zip = newTheme ? null : buildZip(prepared);
      if (zip) {
        const st = await gql(target, M_STAGED_UPLOAD, {
          input: [{ resource: "FILE", filename: "theme.zip", mimeType: "application/zip", httpMethod: "POST", fileSize: String(zip.length) }],
        });
        const tgt = st?.stagedUploadsCreate?.stagedTargets?.[0];
        if (!tgt?.url) throw new Error(errText(st?.stagedUploadsCreate?.userErrors) || "no upload target");
        const form = new FormData();
        for (const p of tgt.parameters || []) form.append(p.name, p.value);
        form.append("file", new Blob([zip], { type: "application/zip" }), "theme.zip");
        const up = await fetch(tgt.url, { method: "POST", body: form });
        if (!up.ok) throw new Error(`theme upload failed (${up.status})`);
        const d = await gql(target, M_THEME_CREATE, { source: tgt.resourceUrl, name: copyName(live.name) });
        const errs = d?.themeCreate?.userErrors || [];
        if (errs.length) throw new Error(errText(errs));
        newTheme = d?.themeCreate?.theme;
      }
      if (!newTheme?.id) throw new Error("Shopify didn't return the new theme");
      consume(newTheme.id);
      const state = await waitForTheme(ctx, newTheme.id);
      if (state === "failed") {
        counters.failed++;
        onLog(`✕ Shopify couldn't process the copied theme ${newTheme.name}. Undo removes it.`);
        return;
      }
      counters.created++;
      onLog(`✓ Theme: ${newTheme.name} with ${prepared.length} files${state === "slow" ? " (Shopify is still processing it)" : ""}. It's unpublished: preview it in Online Store › Themes.`);
    }
  } catch (err) {
    if (isThemeApprovalError(err.message)) {
      counters.skipped++;
      onLog(`${THEME_WAITING} (Shopify said: ${String(err.message).replace(/^GraphQL error: /, "").slice(0, 160)})`);
      return;
    }
    counters.failed++;
    onLog(`✕ Theme copy failed — ${String(err.message).slice(0, 200)}`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  BACKUP BEFORE SYNC (reader)
//
//  Reads what an existing target item looks like just before a sync writes to
//  it, and hands a snapshot to onBackup when the write would change something.
//  An item whose backup can't be read or saved (after two more tries) is left
//  as it is: the sync promised it could be put back.
// ═════════════════════════════════════════════════════════════════════════════
const Q_BACKUP_PRODUCT = `#graphql
  query BackupProduct($id: ID!, $keys: [String!], $cursor: String, $vfirst: Int!, $vkeys: [String!], $vmfFirst: Int!) {
    product(id: $id) {
      title handle descriptionHtml vendor productType tags status templateSuffix
      requiresSellingPlan
      category { id }
      seo { title description }
      metafields(first: 250, keys: $keys) { edges { node { namespace key value type } } }
      variants(first: $vfirst, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node {
          id price compareAtPrice sku barcode taxable inventoryPolicy
          inventoryItem {
            tracked requiresShipping countryCodeOfOrigin harmonizedSystemCode
            unitCost { amount }
            measurement { weight { value unit } }
          }
          metafields(first: $vmfFirst, keys: $vkeys) { edges { node { namespace key value type } } }
        } }
      }
    }
  }`;

const Q_BACKUP_COLLECTION = `#graphql
  query BackupCollection($id: ID!, $keys: [String!]) {
    collection(id: $id) {
      title handle descriptionHtml templateSuffix
      seo { title description }
      image { url altText }
      sortOrder
      ruleSet { appliedDisjunctively rules {
        column relation condition
        conditionObject { ... on CollectionRuleMetafieldCondition {
          metafieldDefinition { id namespace key ownerType type { name } }
        } }
      } }
      sources { ... on CollectionConditionsSource { inclusion { conditions {
        __typename
        ... on CollectionSourceInclusionConditionProductStatus { relation values matchType }
      } } } }
      metafields(first: 250, keys: $keys) { edges { node { namespace key value type } } }
    }
  }`;

const Q_BACKUP_PAGE = `#graphql
  query BackupPage($id: ID!, $keys: [String!]) {
    page(id: $id) {
      title handle body isPublished templateSuffix
      metafields(first: 250, keys: $keys) { edges { node { namespace key value type } } }
    }
  }`;

// What a sync writes on a variant besides price/SKU/barcode, flattened for
// productWouldChange (and the variant metafield keys, so they are kept too).
function backupSellingFields(v) {
  const { variant, inventoryItem } = variantSellingFields(v);
  return {
    ...variant,
    tracked: inventoryItem.tracked,
    requiresShipping: inventoryItem.requiresShipping,
    countryCodeOfOrigin: inventoryItem.countryCodeOfOrigin,
    harmonizedSystemCode: inventoryItem.harmonizedSystemCode,
    cost: inventoryItem.cost,
    metafields: (v.metafields?.edges || [])
      .map((e) => e.node)
      .filter((m) => !isReservedNamespace(m.namespace))
      .map((m) => ({ namespace: m.namespace, key: m.key, value: m.value })),
  };
}

const Q_BACKUP_ARTICLE = `#graphql
  query BackupArticle($id: ID!, $keys: [String!]) {
    article(id: $id) {
      title handle body summary tags isPublished templateSuffix
      author { name }
      metafields(first: 250, keys: $keys) { edges { node { namespace key value type } } }
    }
  }`;

const MENU_ITEM_FIELDS = `title type url resourceId tags`;
const Q_BACKUP_MENU = `#graphql
  query BackupMenu($id: ID!) {
    menu(id: $id) {
      title handle
      items { ${MENU_ITEM_FIELDS}
        items { ${MENU_ITEM_FIELDS}
          items { ${MENU_ITEM_FIELDS}
            items { ${MENU_ITEM_FIELDS} }
          }
        }
      }
    }
  }`;

const mfKeys = (mfs) => (mfs || []).map((m) => `${m.namespace}.${m.key}`).slice(0, 250);

function makeBackupRecorder(ctx, onBackup) {
  // → false; the caller then doesn't write this item
  const failed = (label, err) => {
    ctx.counters.failed++;
    ctx.onLog(`✕ Left as it was: ${label} — a backup of it couldn't be saved (${String(err?.message || err).slice(0, 100)})`);
    return false;
  };
  // keep: reads and saves one backup. → true once it is done (or not needed)
  const attempt = async (label, keep) => {
    for (let n = 1; ; n++) {
      try {
        await keep();
        return true;
      } catch (err) {
        if (n >= 3) return failed(label, err);
        await sleep(1000 * n);
      }
    }
  };
  const save = onBackup;
  return {
    failed,
    product: (gid, label, input, variantFields) => attempt(label, async () => {
      let cursor = null;
      let tp = null;
      const edges = [];
      // variant metafield keys the sync writes; fewer variants per page when
      // there are any, to keep the query under Shopify's cost limit
      const vkeys = [...new Set(variantFields.flatMap((f) => (f.metafields || []).map((m) => `${m.namespace}.${m.key}`)))].slice(0, 50);
      const vfirst = vkeys.length ? Math.max(5, Math.floor(600 / (vkeys.length + 2))) : 250;
      for (let page = 0; page < 500; page++) {
        const d = await gql(ctx.target, Q_BACKUP_PRODUCT, {
          id: gid,
          keys: mfKeys(input.metafields),
          cursor,
          vfirst: Math.min(vfirst, 250),
          vkeys,
          vmfFirst: Math.max(1, vkeys.length),
        });
        if (!d?.product) return;
        if (!tp) tp = d.product;
        edges.push(...(d.product.variants?.edges || []));
        cursor = d.product.variants?.pageInfo?.hasNextPage ? d.product.variants.pageInfo.endCursor : null;
        if (!cursor) break;
      }
      const snap = productSnapshot({ ...tp, variants: { edges } }, input.metafields, vkeys);
      if (productWouldChange(snap, input, variantFields)) await save("product", gid, label, snap);
    }),
    collection: (gid, label, input, newRuleSet, newStatusConditions) => attempt(label, async () => {
      const d = await gql(ctx.target, Q_BACKUP_COLLECTION, { id: gid, keys: mfKeys(input.metafields) });
      if (!d?.collection) return;
      const snap = collectionSnapshot(d.collection, input.metafields);
      if (collectionWouldChange(snap, input, newRuleSet, newStatusConditions, { metaobjectIds: ctx._ruleMetaobjectIds })) {
        await save("collection", gid, label, snap);
      }
    }),
    page: (gid, label, input) => attempt(label, async () => {
      const d = await gql(ctx.target, Q_BACKUP_PAGE, { id: gid, keys: mfKeys(input.metafields) });
      if (!d?.page) return;
      const snap = pageSnapshot(d.page, input.metafields);
      if (pageWouldChange(snap, input)) await save("page", gid, label, snap);
    }),
    article: (gid, label, input) => attempt(label, async () => {
      const d = await gql(ctx.target, Q_BACKUP_ARTICLE, { id: gid, keys: mfKeys(input.metafields) });
      if (!d?.article) return;
      const snap = articleSnapshot(d.article, input.metafields);
      if (articleWouldChange(snap, input)) await save("article", gid, label, snap);
    }),
    // menus are replaced whole, so the whole menu is kept
    menu: (gid, label) => attempt(label, async () => {
      const d = await gql(ctx.target, Q_BACKUP_MENU, { id: gid });
      if (d?.menu) await save("menu", gid, label, menuSnapshot(d.menu));
    }),
    // Sales channels switched and products added to a collection:
    // { channels: { published, unpublished } | null } or { addedProducts: [ids] }
    placement: async (gid, label, { channels = null, addedProducts = [] }) =>
      !channels && !addedProducts.length
        ? true
        : attempt(label, () => save("placement", gid, label, { channels, addedProducts })),
    // what the caller already read from this store (policy text, a redirect)
    raw: (kind, gid, label, snap) => attempt(label, () => save(kind, gid, label, snap)),
  };
}

// ═════════════════════════════════════════════════════════════════════════════
//  ORCHESTRATOR
// ═════════════════════════════════════════════════════════════════════════════
// Types whose items are made with one write: an item that is there after a
// restart is complete. The others can be half made.
const ONE_WRITE = {
  ...Object.fromEntries(
    ["policies", "locations", "metafields", "files", "metaobjects", "pages", "blogPosts", "redirects", "menus", "giftCards", "orders", "shipping"].map((t) => [t, "created"]),
  ),
  translations: "updated",
};

const RUNNERS = {
  products: migrateProducts,
  collections: migrateCollections,
  pages: migratePages,
  discounts: migrateDiscounts,
  files: migrateFiles,
  menus: migrateMenus,
  redirects: migrateRedirects,
  metaobjects: migrateMetaobjects,
  blogPosts: migrateBlogPosts,
  metafields: migrateMetafields,
  orders: migrateOrders,
  customers: migrateCustomers,
  inventory: migrateInventory,
  translations: migrateTranslations,
  giftCards: migrateGiftCards,
  policies: migratePolicies,
  theme: migrateTheme,
  locations: migrateLocations,
  shipping: migrateShipping,
  markets: migrateMarkets,
  b2b: migrateB2B,
  sellingPlans: migrateSellingPlans,
};

// Order matters:
//  • metafield/metaobject definitions first so copied field values stick;
//  • files BEFORE products/collections/pages, so file_reference metafields have
//    something on the target to resolve to (they used to run after, which made
//    every file reference unresolvable);
//  • products before collections so manual-collection membership (#7) can
//    resolve its members by handle on the target;
//  • menus after the resources they link to.
// All cross-references use live handle/SKU/filename lookups, not stored maps.
// ═════════════════════════════════════════════════════════════════════════════
//  STOCK LEVELS
//
//  Quantities live per location, so a level is copied to the target location
//  with the same name. Two single-location stores map to each other whatever
//  their locations are called. Variants are matched by product handle and
//  variant title, falling back to SKU. Shopify requires @idempotent on these two
//  mutations from 2026-04; the schema check can't see that, only a live run can.
// ═════════════════════════════════════════════════════════════════════════════
const Q_SOURCE_INVENTORY = `#graphql
  query SourceInventory($cursor: String) {
    inventoryItems(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id tracked
        variants(first: 1) { nodes { title sku product { handle title } } }
        inventoryLevels(first: 20) {
          pageInfo { hasNextPage endCursor }
          edges { node {
            location { name }
            quantities(names: ["available"]) { name quantity }
          } }
        }
      } }
    }
  }`;

// an item stocked at more than 20 locations: the rest of its levels
const Q_SOURCE_MORE_LEVELS = `#graphql
  query SourceMoreLevels($id: ID!, $cursor: String) {
    inventoryItem(id: $id) {
      inventoryLevels(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node {
          location { name }
          quantities(names: ["available"]) { name quantity }
        } }
      }
    }
  }`;

// every location (paged with fetchAll): a store past one page would
// otherwise have its later locations' stock silently left out
const Q_LOCATIONS = `#graphql
  query Locations($cursor: String) {
    locations(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name } }
    }
  }`;

const Q_TARGET_VARIANT_STOCK = `#graphql
  query TargetVariantStock($handle: String!, $cursor: String) {
    productByHandle: productByIdentifier(identifier: { handle: $handle }) {
      variants(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges { node {
          title sku
          inventoryItem { id tracked }
        } }
      }
    }
  }`;

const M_INVENTORY_TRACK = `#graphql
  mutation TrackItem($id: ID!, $input: InventoryItemInput!) {
    inventoryItemUpdate(id: $id, input: $input) {
      inventoryItem { id }
      userErrors { field message }
    }
  }`;

const M_INVENTORY_ACTIVATE = `#graphql
  mutation ActivateStock($inventoryItemId: ID!, $locationId: ID!, $key: String!) {
    inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $key) {
      inventoryLevel { id }
      userErrors { field message }
    }
  }`;

const M_INVENTORY_SET = `#graphql
  mutation SetStock($input: InventorySetQuantitiesInput!, $key: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $key) {
      userErrors { field message }
    }
  }`;

export const NEEDS_PERMISSION = /access denied|access scope|not approved|required access/i;

async function setStock(ctx, quantities) {
  const send = async () => {
    const d = await gql(ctx.target, M_INVENTORY_SET, {
      input: { name: "available", reason: "correction", quantities },
      key: randomUUID(),
    });
    return d?.inventorySetQuantities?.userErrors || [];
  };
  let errs = await send();
  // A variant isn't stocked at a location until it's activated there.
  if (errs.length && /stocked|not active|activat/i.test(errText(errs))) {
    for (const q of quantities) {
      await gql(ctx.target, M_INVENTORY_ACTIVATE, {
        inventoryItemId: q.inventoryItemId,
        locationId: q.locationId,
        key: randomUUID(),
      });
    }
    errs = await send();
  }
  return errs;
}

// The stock of one product just created by an instant sync, location by
// location (matched by name, like migrateInventory). Part of creating the
// product, so it uses no stock-level quota.
const Q_SOURCE_PRODUCT_STOCK = `#graphql
  query SourceProductStock($id: ID!, $cursor: String) {
    product(id: $id) {
      variants(first: 25, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          title sku
          inventoryItem {
            id
            tracked
            inventoryLevels(first: 20) {
              pageInfo { hasNextPage endCursor }
              nodes { location { name } quantities(names: ["available"]) { name quantity } }
            }
          }
        }
      }
    }
  }`;

// The rest of a variant's stock levels when it is stocked at more than the
// 20 locations read with the product.
const Q_SOURCE_ITEM_LEVELS = `#graphql
  query SourceItemLevels($id: ID!, $cursor: String) {
    inventoryItem(id: $id) {
      inventoryLevels(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { location { name } quantities(names: ["available"]) { name quantity } }
      }
    }
  }`;

// Which variant of this store each source variant of one product gives its
// stock to: by title, else by a SKU only one variant on each side has.
// → { to: Map(source → target), unsure: [source] }
function stockTargets(sources, targets) {
  const { updates, unsure } = matchVariants(
    sources,
    targets.filter((v) => v.inventoryItem?.id).map((v) => ({ ...v, id: v.inventoryItem.id })),
    (v) => v.title || null,
  );
  return { to: new Map(updates.map((u) => [u.source, u.target])), unsure };
}

async function copyStockForNewProduct(ctx, sourceProductId, targetHandle, title) {
  try {
    if (!ctx._stockLocations) {
      const src = await fetchAll(ctx.source, Q_LOCATIONS, "locations");
      const tgt = await fetchAll(ctx.target, Q_LOCATIONS, "locations");
      ctx._stockLocations = { src, tgt, byName: new Map(tgt.map((l) => [l.name.toLowerCase(), l])) };
    }
    const { src, tgt, byName } = ctx._stockLocations;
    const oneToOne = src.length === 1 && tgt.length === 1;
    const locationFor = (name) => byName.get(String(name).toLowerCase()) || (oneToOne ? tgt[0] : null);

    const sourceVariants = [];
    let cursor = null;
    do {
      const d = await gql(ctx.source, Q_SOURCE_PRODUCT_STOCK, { id: sourceProductId, cursor });
      const conn = d?.product?.variants;
      sourceVariants.push(...(conn?.nodes || []));
      cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor);
    for (const sv of sourceVariants) {
      const item = sv.inventoryItem;
      let page = item?.inventoryLevels?.pageInfo;
      if (!item?.tracked || !item.id || !page?.hasNextPage) continue;
      const levels = item.inventoryLevels.nodes || [];
      while (page?.hasNextPage) {
        const d = await gql(ctx.source, Q_SOURCE_ITEM_LEVELS, { id: item.id, cursor: page.endCursor });
        const conn = d?.inventoryItem?.inventoryLevels;
        levels.push(...(conn?.nodes || []));
        page = conn?.pageInfo;
      }
      item.inventoryLevels.nodes = levels;
    }

    const targetVariants = [];
    cursor = null;
    do {
      const d = await gql(ctx.target, Q_TARGET_VARIANT_STOCK, { handle: targetHandle, cursor });
      const conn = d?.productByHandle?.variants;
      targetVariants.push(...(conn?.edges || []).map((e) => e.node));
      cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor);

    const quantities = [];
    const { to, unsure } = stockTargets(sourceVariants, targetVariants);
    if (unsure.length) {
      ctx.onLog(`  ⚠ ${title}: stock of ${unsure.length} variant(s) not copied — SKU ${unsure[0].sku} is on several of its variants`);
    }
    for (const sv of sourceVariants) {
      if (!sv.inventoryItem?.tracked) continue;
      const match = to.get(sv);
      if (!match?.inventoryItem?.id) continue;
      for (const level of sv.inventoryItem.inventoryLevels?.nodes || []) {
        const location = locationFor(level.location?.name);
        if (!location) continue;
        quantities.push({
          inventoryItemId: match.inventoryItem.id,
          locationId: location.id,
          quantity: level.quantities?.[0]?.quantity ?? 0,
          changeFromQuantity: null,
        });
      }
    }
    if (!quantities.length) return;
    for (const batch of chunk(quantities, 250)) {
      const errs = await setStock(ctx, batch);
      if (errs.length) {
        ctx.onLog(`  ⚠ Stock not copied for ${title} — ${errText(errs)}`);
        return;
      }
    }
    ctx.onLog(`  + stock copied for ${title}`);
  } catch (err) {
    ctx.onLog(`  ⚠ Stock not copied for ${title} — ${String(err.message).slice(0, 100)}`);
  }
}

// the handles of the products a filtered run copies
const Q_FILTERED_PRODUCT_HANDLES = `#graphql
  query FilteredProductHandles($query: String, $cursor: String) {
    products(first: 250, after: $cursor, query: $query) {
      pageInfo { hasNextPage endCursor }
      edges { node { handle } }
    }
  }`;

// Every stock item of the source store is held until its product is matched:
// 100,000 of them as Shopify sends them fill the server's memory. Kept here:
// the same facts, with each product and location once and levels as pairs.
function stockItemKeeper() {
  const products = new Map();
  const names = new Map();
  const once = (map, key, value) => {
    if (!map.has(key)) map.set(key, value);
    return map.get(key);
  };
  return (item) => {
    const v = item.variants?.nodes?.[0];
    const levels = [];
    for (const { node } of item.inventoryLevels?.edges || []) {
      levels.push(once(names, node.location?.name, node.location?.name), node.quantities?.[0]?.quantity ?? null);
    }
    return {
      id: item.id,
      tracked: !!item.tracked,
      variant: v ? { title: v.title, sku: v.sku, product: v.product && once(products, v.product.handle, v.product) } : null,
      levels,
      more: item.inventoryLevels?.pageInfo?.hasNextPage ? item.inventoryLevels.pageInfo.endCursor : null,
    };
  };
}

const Q_STOCK_HERE = `#graphql
  query StockHere($id: ID!, $cursor: String) {
    inventoryItem(id: $id) {
      inventoryLevels(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { location { id } quantities(names: ["available"]) { quantity } }
      }
    }
  }`;

// → location id → available, on this store
async function stockHere(ctx, id) {
  const out = new Map();
  let cursor = null;
  do {
    const c = (await gql(ctx.target, Q_STOCK_HERE, { id, cursor }))?.inventoryItem?.inventoryLevels;
    for (const n of c?.nodes || []) out.set(n.location?.id, n.quantities?.[0]?.quantity);
    cursor = c?.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null;
  } while (cursor);
  return out;
}

async function migrateInventory(ctx) {
  const { source, target, onLog, counters, consume } = ctx;

  let items, sourceLocations, targetLocations;
  // a run limited to some products sets stock on those products only
  let allowed = null;
  try {
    if (ctx.productQuery) {
      const list = await fetchAll(source, Q_FILTERED_PRODUCT_HANDLES, "products", { query: ctx.productQuery });
      allowed = new Set(list.map((p) => p.handle));
      onLog(`Stock levels: only the ${allowed.size} product(s) matching ${ctx.productQuery}.`);
    }
    sourceLocations = await fetchAll(source, Q_LOCATIONS, "locations");
    targetLocations = await fetchAll(target, Q_LOCATIONS, "locations");
    items = await fetchAll(source, Q_SOURCE_INVENTORY, "inventoryItems", {}, (n) =>
      onLog(`Fetched ${n} stock items…`),
      stockItemKeeper(),
    );
  } catch (err) {
    if (NEEDS_PERMISSION.test(err.message)) {
      onLog(
        "⚠ Stock can't be copied yet — open ZS Store Sync & Backup on both stores to approve the new inventory permission.",
      );
      return;
    }
    throw err;
  }

  const byName = new Map(targetLocations.map((l) => [l.name.toLowerCase(), l]));
  const oneToOne = sourceLocations.length === 1 && targetLocations.length === 1;
  const locationFor = (name) =>
    byName.get(String(name).toLowerCase()) || (oneToOne ? targetLocations[0] : null);

  const targetVariants = new Map();
  const variantsOf = async (handle) => {
    if (!targetVariants.has(handle)) {
      // every variant, not just the first 100
      const list = [];
      let cursor = null;
      let pages = 0;
      do {
        const d = await gql(target, Q_TARGET_VARIANT_STOCK, { handle, cursor });
        const conn = d?.productByHandle?.variants;
        list.push(...(conn?.edges || []).map((e) => e.node));
        cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
      } while (cursor && ++pages < 20);
      targetVariants.set(handle, list);
    }
    return targetVariants.get(handle);
  };

  // all source variants of a product: needed to tell whether a SKU is shared
  const sourceVariantsOf = new Map();
  for (const { variant: v } of items) {
    const h = v?.product?.handle;
    if (!h) continue;
    if (!sourceVariantsOf.has(h)) sourceVariantsOf.set(h, []);
    sourceVariantsOf.get(h).push(v);
  }
  const matches = new Map(); // handle → stockTargets
  const toldSku = new Set();
  // a product whose items are all done is let go of
  const left = new Map([...sourceVariantsOf].map(([h, list]) => [h, list.length]));
  let doneHandle = null;
  const release = () => {
    if (!doneHandle) return;
    const n = left.get(doneHandle) - 1;
    left.set(doneHandle, n);
    if (n <= 0) for (const m of [matches, targetVariants, sourceVariantsOf]) m.delete(doneHandle);
    doneHandle = null;
  };

  for (const item of items) {
    release();
    // migrate: each stock write is billed, so quota is checked; sync: stock
    // updates are free like other sync updates (lib/sync-billing.js)
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping stock levels.");
      break;
    }
    // InventoryItem.variant is deprecated (2026-10); an item has one variant
    const { variant } = item;
    const name = `${variant?.product?.title} / ${variant?.title}`;
    doneHandle = variant?.product?.handle || null;
    if (!(await ctx.next(item.id, name))) continue;
    if (variant && !stockItemAllowed(allowed, variant.product?.handle)) continue; // outside the filter
    if (!variant || !item.tracked) {
      counters.skipped++;
      continue;
    }

    try {
      const { handle } = variant.product;
      if (!matches.has(handle)) matches.set(handle, stockTargets(sourceVariantsOf.get(handle), await variantsOf(handle)));
      const { to, unsure } = matches.get(handle);
      if (unsure.includes(variant)) {
        counters.failed++;
        const key = `${handle}|${variant.sku}`;
        if (!toldSku.has(key)) {
          toldSku.add(key);
          onLog(`✕ Stock not copied: ${variant.product.title} — SKU ${variant.sku} is on several of its variants, so it isn't clear which one is meant. Nothing was changed; give each variant its own SKU.`);
        }
        continue;
      }
      const match = to.get(variant);
      if (!match) {
        counters.skipped++;
        onLog(`↪︎ Skipped (not on this store): ${name}`);
        continue;
      }
      // more than 20 locations: read the rest of this item's levels
      const levels = [];
      for (let i = 0; i < item.levels.length; i += 2) levels.push({ name: item.levels[i], quantity: item.levels[i + 1] });
      if (item.more) {
        const rest = { edges: [], pageInfo: { hasNextPage: true, endCursor: item.more } };
        await pageRest(rest, async (cursor) => {
          const d = await gql(source, Q_SOURCE_MORE_LEVELS, { id: item.id, cursor });
          return d?.inventoryItem?.inventoryLevels;
        });
        for (const { node } of rest.edges) levels.push({ name: node.location?.name, quantity: node.quantities?.[0]?.quantity ?? null });
      }

      const quantities = [];
      const unmatched = [];
      let unread = false;
      for (const { name: locationName, quantity } of levels) {
        const location = locationFor(locationName);
        if (!location) {
          unmatched.push(locationName);
          continue;
        }
        if (quantity == null) {
          unread = true; // never taken for 0
          continue;
        }
        quantities.push({
          inventoryItemId: match.inventoryItem.id,
          locationId: location.id,
          quantity,
          changeFromQuantity: null,
        });
      }
      if (unmatched.length) {
        onLog(`  ⚠ No location named ${unmatched.join(", ")} on this store — ${name}`);
      }
      if (unread) {
        counters.failed++;
        onLog(`✕ Stock failed: ${name} — the source store didn't give its quantity; nothing was changed`);
        continue;
      }
      if (!quantities.length) {
        counters.skipped++;
        continue;
      }

      // Being written when the server restarted: looked up instead of written
      // again, which would undo what was sold here since.
      if (ctx.inDoubt()) {
        const here = await stockHere(ctx, match.inventoryItem.id);
        if (quantities.every((q) => here.get(q.locationId) === q.quantity)) {
          counters.updated++;
          if (updateIsBilled(ctx.mode)) consume();
          onLog(`↻ Stock: ${name}`);
        } else {
          counters.failed++;
          onLog(`✕ Stock not certain: ${name} — the server restarted while it was being set, and the quantity here now differs from the source store's (it may have sold here since). It wasn't set again; please check it by hand.`);
        }
        continue;
      }

      if (!match.inventoryItem.tracked) {
        const t = await gql(target, M_INVENTORY_TRACK, {
          id: match.inventoryItem.id,
          input: { tracked: true },
        });
        const tErrs = t?.inventoryItemUpdate?.userErrors;
        // the stock is still set below; untracked, Shopify doesn't count it
        if (tErrs?.length) onLog(`  ⚠ Stock tracking couldn't be turned on for ${name} — ${errText(tErrs)}`);
      }
      const errs = await setStock(ctx, quantities);
      if (errs.length) {
        counters.failed++;
        onLog(`✕ Stock failed: ${name} — ${errText(errs)}`);
      } else {
        counters.updated++;
        if (updateIsBilled(ctx.mode)) consume();
        onLog(`↻ Stock: ${name}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ Stock error: ${name} — ${String(err.message).slice(0, 120)}`);
    }
    await sleep(120);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
//  TRANSLATIONS
//
//  Copies translations for every language of the source store. Languages the
//  target doesn't have yet are added to it unpublished (write_locales). A
//  translation is registered against a digest of the TARGET's own content, so
//  the digest is always read from the target. Migrate keeps translations the
//  target already has; sync replaces them.
//
//  How each resource type finds its copy on the target is listed in
//  app/lib/translation-match.js: by handle / SKU / filename ("mapped"), menu
//  handle and link position ("menu"), the store itself ("shop"), owner +
//  namespace.key ("metafield"), product handle + option name ("option"), or by
//  identical original text ("digest": policies, notification templates,
//  delivery methods, selling plans, theme content...).
// ═════════════════════════════════════════════════════════════════════════════
const Q_SHOP_LOCALES = `#graphql
  query ShopLocales {
    shopLocales { locale primary published }
  }`;

const M_SHOP_LOCALE_ENABLE = `#graphql
  mutation EnableLocale($locale: String!) {
    shopLocaleEnable(locale: $locale) {
      shopLocale { locale published }
      userErrors { field message }
    }
  }`;

const Q_SOURCE_TRANSLATIONS = `#graphql
  query SourceTranslations($type: TranslatableResourceType!, $locale: String!, $cursor: String) {
    translatableResources(first: 50, resourceType: $type, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        resourceId
        translatableContent { key digest }
        translations(locale: $locale) { key value }
      } }
    }
  }`;

const Q_TARGET_TRANSLATABLE_LIST = `#graphql
  query TargetTranslatableList($type: TranslatableResourceType!, $locale: String!, $cursor: String) {
    translatableResources(first: 50, resourceType: $type, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        resourceId
        translatableContent { key digest }
        translations(locale: $locale) { key }
      } }
    }
  }`;

const Q_TARGET_TRANSLATABLE = `#graphql
  query TargetTranslatable($id: ID!, $locale: String!) {
    translatableResource(resourceId: $id) {
      translatableContent { key digest }
      translations(locale: $locale) { key }
    }
  }`;

const M_TRANSLATIONS_REGISTER = `#graphql
  mutation RegisterTranslations($resourceId: ID!, $translations: [TranslationInput!]!) {
    translationsRegister(resourceId: $resourceId, translations: $translations) {
      userErrors { field message }
    }
  }`;

const Q_SHOP_ID = `#graphql
  query ShopId { shop { id } }`;

const Q_METAFIELD_OWNER = `#graphql
  query MetafieldOwner($id: ID!) {
    node(id: $id) {
      ... on Metafield {
        namespace key
        owner {
          __typename
          ... on Product { id handle }
          ... on Collection { id handle }
          ... on Page { id handle }
          ... on Article { id handle }
          ... on ProductVariant { id sku }
          ... on Shop { id }
        }
      }
    }
  }`;

const Q_TARGET_METAFIELD_ID = `#graphql
  query TargetMetafieldId($id: ID!, $namespace: String!, $key: String!) {
    node(id: $id) {
      ... on HasMetafields { metafield(namespace: $namespace, key: $key) { id } }
    }
  }`;

const Q_PRODUCT_OPTIONS_ALL = `#graphql
  query ProductOptionsAll($cursor: String) {
    products(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { handle options { id name optionValues { id name } } } }
    }
  }`;

const Q_TARGET_PRODUCT_OPTIONS = `#graphql
  query TargetProductOptions($handle: String!) {
    productByHandle: productByIdentifier(identifier: { handle: $handle }) { options { id name optionValues { id name } } }
  }`;

// source menu / link gid → target gid (menus by handle, links by position)
async function menuTranslationMap(ctx) {
  if (ctx._menuMap) return ctx._menuMap;
  const map = new Map();
  try {
    const src = await fetchAll(ctx.source, Q_MENUS, "menus");
    const tgt = await fetchAll(ctx.target, Q_MENUS, "menus");
    const tByHandle = new Map(tgt.map((m) => [m.handle, m]));
    for (const m of src) {
      const t = tByHandle.get(m.handle);
      if (!t) continue;
      map.set(m.id, t.id);
      const tPaths = menuLinkPaths(t);
      // Menus list items as MenuItem gids; translations call the same item a
      // Link (same number), so both spellings are mapped.
      const asLink = (gid) => String(gid).replace("/MenuItem/", "/Link/");
      for (const [path, id] of menuLinkPaths(m)) {
        if (!tPaths.has(path)) continue;
        map.set(id, tPaths.get(path));
        map.set(asLink(id), asLink(tPaths.get(path)));
      }
    }
  } catch {
    /* menus not readable — their translations are skipped */
  }
  ctx._menuMap = map;
  return map;
}

async function optionTranslationTarget(ctx, sourceId) {
  if (!ctx._optionIndex) {
    const idx = new Map();
    try {
      for (const p of await fetchAll(ctx.source, Q_PRODUCT_OPTIONS_ALL, "products")) {
        for (const o of p.options || []) {
          idx.set(o.id, { handle: p.handle, option: o.name });
          for (const v of o.optionValues || []) idx.set(v.id, { handle: p.handle, option: o.name, value: v.name });
        }
      }
    } catch {
      /* no index */
    }
    ctx._optionIndex = idx;
    ctx._targetOptions = new Map();
  }
  const hit = ctx._optionIndex.get(sourceId);
  if (!hit) return null;
  if (!ctx._targetOptions.has(hit.handle)) {
    const d = await gql(ctx.target, Q_TARGET_PRODUCT_OPTIONS, { handle: hit.handle });
    ctx._targetOptions.set(hit.handle, d?.productByHandle?.options || []);
  }
  const opt = ctx._targetOptions.get(hit.handle).find((o) => o.name === hit.option);
  if (!opt) return null;
  if (hit.value == null) return opt.id;
  return (opt.optionValues || []).find((v) => v.name === hit.value)?.id || null;
}

async function targetShopId(ctx) {
  if (!ctx._targetShopId) ctx._targetShopId = (await gql(ctx.target, Q_SHOP_ID))?.shop?.id || null;
  return ctx._targetShopId;
}

async function metafieldTranslationTarget(ctx, sourceId) {
  const d = await gql(ctx.source, Q_METAFIELD_OWNER, { id: sourceId });
  const mf = d?.node;
  if (!mf?.owner) return null;
  const ownerId = mf.owner.__typename === "Shop" ? await targetShopId(ctx) : await findOnTarget(ctx, mf.owner);
  if (!ownerId) return null;
  const t = await gql(ctx.target, Q_TARGET_METAFIELD_ID, { id: ownerId, namespace: mf.namespace, key: mf.key });
  return t?.node?.metafield?.id || null;
}

// → target resource id for a source translatable resource (non-digest kinds)
async function translationTarget(ctx, kind, resourceId) {
  switch (kind) {
    case "mapped":
      return mapGid(ctx, resourceId);
    case "menu":
      return (await menuTranslationMap(ctx)).get(resourceId) || null;
    case "shop":
      return targetShopId(ctx);
    case "metafield":
      return metafieldTranslationTarget(ctx, resourceId);
    case "option":
      return optionTranslationTarget(ctx, resourceId);
    default:
      return null;
  }
}

async function migrateTranslations(ctx) {
  const { source, target, onLog, counters, consume } = ctx;

  let sourceLocales, targetLocales;
  try {
    sourceLocales = (await gql(source, Q_SHOP_LOCALES))?.shopLocales || [];
    targetLocales = (await gql(target, Q_SHOP_LOCALES))?.shopLocales || [];
  } catch (err) {
    if (NEEDS_PERMISSION.test(err.message)) {
      onLog(
        "⚠ Translations can't be copied yet — open ZS Store Sync & Backup on both stores to approve the new translations permission.",
      );
      return;
    }
    throw err;
  }

  const onTarget = new Set(targetLocales.map((l) => l.locale));
  const wanted = sourceLocales.filter((l) => !l.primary).map((l) => l.locale);
  const locales = wanted.filter((l) => onTarget.has(l));
  for (const l of wanted.filter((x) => !onTarget.has(x))) {
    if (ctx.dryRun) {
      onLog(`• Would add language ${l} to this store (unpublished)`);
      continue;
    }
    try {
      const d = await gql(target, M_SHOP_LOCALE_ENABLE, { locale: l });
      const errs = d?.shopLocaleEnable?.userErrors;
      if (errs?.length) onLog(`⚠ Language ${l} couldn't be added here — ${errText(errs)}`);
      else {
        locales.push(l);
        onLog(`✓ Added language ${l} to this store, unpublished — publish it in Settings › Languages when it's ready`);
      }
    } catch (err) {
      onLog(
        NEEDS_PERMISSION.test(err.message)
          ? `⚠ Add language ${l} to this store first (or approve ZS Store Sync & Backup's new languages permission)`
          : `⚠ Language ${l} couldn't be added — ${String(err.message).slice(0, 100)}`,
      );
    }
  }
  if (!locales.length) {
    onLog("No languages in common between the two stores.");
    return;
  }

  for (const locale of locales) {
    for (const type of TRANSLATION_ORDER) {
      // billed in a migrate run only (see stock levels)
      if (ctx.stopOnQuota()) {
        onLog("Quota reached — stopping translations.");
        return;
      }
      const kind = TRANSLATION_TYPES[type];
      let resources;
      try {
        resources = await fetchAll(source, Q_SOURCE_TRANSLATIONS, "translatableResources", { type, locale });
      } catch (err) {
        if (err.stopped) throw err;
        onLog(`↪︎ ${type.toLowerCase()} translations not readable — ${String(err.message).slice(0, 100)}`);
        continue;
      }
      resources = resources.filter((r) => r.translations?.length);
      if (!resources.length) continue;

      // digest kinds: all target resources of this type, read once
      let targetList = null;
      if (kind === "digest") {
        try {
          targetList = await fetchAll(target, Q_TARGET_TRANSLATABLE_LIST, "translatableResources", { type, locale });
        } catch {
          targetList = [];
        }
      }
      let unmatched = 0;

      for (const res of resources) {
        if (ctx.stopOnQuota()) {
          onLog("Quota reached — stopping translations.");
          return;
        }
        const label = `${type.toLowerCase().replace(/_/g, " ")} ${res.resourceId.split("/").pop()} (${locale})`;
        if (!(await ctx.next(`${locale}/${res.resourceId}`, label))) continue;
        try {
          let targetId;
          let content;
          let existing;
          if (kind === "digest") {
            const hit = bestDigestMatch(res.translatableContent, targetList);
            targetId = hit?.resourceId || null;
            content = hit?.translatableContent || [];
            existing = new Set((hit?.translations || []).map((t) => t.key));
          } else {
            targetId = await translationTarget(ctx, kind, res.resourceId);
            if (targetId) {
              const d = await gql(target, Q_TARGET_TRANSLATABLE, { id: targetId, locale });
              content = d?.translatableResource?.translatableContent || [];
              existing = new Set((d?.translatableResource?.translations || []).map((t) => t.key));
            }
          }
          if (!targetId) {
            counters.skipped++;
            unmatched++;
            // name the first few; a store missing hundreds of pages gets one summary line
            if (kind !== "digest" && unmatched <= 5) onLog(`↪︎ Skipped (not on this store): ${label}`);
            continue;
          }
          let translations = translationsToRegister(res.translations, content, existing, locale, ctx.mode === "sync");
          if (!translations.length) {
            counters.skipped++;
            continue;
          }
          if (ctx.dryRun) {
            counters.skipped++;
            continue;
          }
          for (const tr of translations) if (/body|description/i.test(tr.key)) tr.value = await ctx.moveTextImages(tr.value, true);
          translations = translations.filter((tr) => tr.value !== undefined);
          if (!translations.length) {
            counters.skipped++;
            continue;
          }
          // Shopify takes at most 100 keys per translationsRegister call (and 250 items per
          // input array), so big resources such as theme JSON templates go in chunks.
          const errs = [];
          for (let i = 0; i < translations.length; i += 100) {
            const r = await gql(target, M_TRANSLATIONS_REGISTER, {
              resourceId: targetId,
              translations: translations.slice(i, i + 100),
            });
            errs.push(...(r?.translationsRegister?.userErrors || []));
            if (i + 100 < translations.length) await sleep(120);
          }
          if (errs?.length) {
            counters.failed++;
            onLog(`✕ Translation failed: ${label} — ${errText(errs)}`);
          } else {
            counters.updated++;
            if (updateIsBilled(ctx.mode)) consume();
            onLog(`↻ Translated: ${label}`);
          }
        } catch (err) {
          counters.failed++;
          onLog(`✕ Translation error: ${label} — ${String(err.message).slice(0, 120)}`);
        }
        await sleep(120);
      }
      if (kind !== "digest" && unmatched > 5) {
        onLog(`↪︎ …${unmatched} ${type.toLowerCase().replace(/_/g, " ")} translation(s) (${locale}) skipped in all — those items aren't on this store yet`);
      }
      if (kind === "digest" && unmatched) {
        onLog(
          `↪︎ ${unmatched} ${type.toLowerCase().replace(/_/g, " ")} translation(s) (${locale}) skipped — the original text isn't the same on this store${type.startsWith("ONLINE_STORE_THEME") ? " (or the theme isn't here yet)" : ""}`,
        );
      }
    }
  }
  onLog("  Market-specific translations aren't copied.");
}

// Modules that only create behind canCreate(), so they can report item by item.
// (blog posts: a missing blog is reported, not created, in a dry run; gift
// cards only read before canCreate). Metaobjects, files and metafields write
// without that guard, so the preview lists them as not checked.
export const DRY_RUN_TYPES = [
  "products",
  "collections",
  "pages",
  "blogPosts",
  "discounts",
  "redirects",
  "menus",
  "locations",
  "shipping",
  "markets",
  "b2b",
  "sellingPlans",
  "giftCards",
];

const RUN_ORDER = [
  "policies",
  // before stock levels and shipping, which match locations by name
  "locations",
  "metafields",
  "files",
  "metaobjects",
  "products",
  "inventory",
  "collections",
  "pages",
  "blogPosts",
  "redirects",
  // menus link to collections/pages/blogs by handle — run after them
  "menus",
  // the next three attach products / variants that must already be here
  "shipping",
  "sellingPlans",
  "markets",
  // needs products, collections, pages, articles, menus, shipping rates and
  // selling plans to exist on the target
  "translations",
  // before orders, so each copied order is attached to its customer
  "customers",
  // contacts are linked to customers by email; before orders, so B2B orders
  // and drafts find their company, location and contact
  "b2b",
  // after markets, customers and b2b: discounts limited to specific
  // customers or markets look those up on this store. Nothing earlier
  // depends on discounts (orders carry discount codes as plain text).
  "discounts",
  "orders",
  // after customers, so each card can be linked to its customer
  "giftCards",
  // last: checks that what the theme points at already exists here
  "theme",
];

/**
 * @param {object}   opts
 * @param {object}   opts.source   admin client for source shop
 * @param {object}   opts.target   admin client for target shop
 * @param {string[]} opts.types    data types to migrate
 * @param {object}   opts.limits   per-type hard limits { products: 500, ... }
 * @param {function} opts.onLog    (msg:string) => void
 */
export async function runMigration({
  source,
  target,
  types,
  limits = {},
  mode = "migrate",
  onLog = () => {},
  // Fired for every item that consumes quota, as it happens. The caller uses
  // this to bill quota incrementally: a run that dies part-way (machine
  // restart, deploy, crash) must still be charged for what it already created,
  // otherwise the whole run is free.
  onConsume = () => {},
  // products(query:) string narrowing which source products are copied
  // Fired with the gid of every item created, for Undo.
  onCreated = () => {},
  // writes the recorded ids down now rather than with the next batch
  saveCreated = async () => {},
  productQuery = null,
  // true once the merchant pressed Stop. Every module already checks quota
  // before each item, so stopping goes through those same checks.
  shouldStop = () => false,
  // Price rule for this pairing (app/lib/price-rules.js), or null.
  priceRule = null,
  // (kind, gid, label, snapshot) => Promise — set when this run keeps backups
  // of what a sync overwrites. Only used in sync mode.
  onBackup = null,
  // per-run choices, e.g. { themeLicence: true }
  options = {},
  // "source>target" shop domains, for per-pairing memory (lib/media-failures.js)
  pairingKey = null,
  // when this run began, before any restart
  startedAt = new Date(),
  // (gid) => Promise<boolean>: did an earlier StoreSync run create this item
  // on this store (JobCreatedItem)? Used before adding codes to a discount.
  isCreatedItem = null,
  // per-pairing memory of which source media a sync added as which product
  // media here: { load(sourceIds) → Promise<Map>, save([{ sourceId, targetId }]) }
  mediaLinks = null,
  // which product here is the copy of which source product (ProductLink):
  // { get(sourceGid) → { targetGid, unfinished } | null, sourceOf(targetGid) →
  //   sourceGid | null, otherStore(targetGid) → shop | null, remove(sourceGid),
  //   save(sourceGid, targetGid, { unfinished, created }?) }
  productLinks = null,
  // (type, withinMs) => Promise<[gid]>: items of that kind ("Order",
  // "DraftOrder") StoreSync created on this store lately (JobCreatedItem)
  recentCreatedItems = null,
  // how far this run is, for going on after a restart (lib/run-progress.js):
  // { rows: what an interrupted part saved, created: [gid] it made,
  //   save: (row) => Promise }
  progress: saved = null,
}) {
  const dryRun = mode === "dryrun";
  // Stop also works while a long list of the source store is being read.
  const realSource = source;
  source = {
    graphql: (query, options) => realSource.graphql(query, options),
    refresh: realSource.refresh ? () => realSource.refresh() : undefined,
    shouldStop,
  };
  // A dry run must never write, whatever a module tries: mutations are refused
  // here rather than trusting every code path to check.
  if (dryRun) {
    const realTarget = target;
    target = {
      graphql: (query, options) => {
        if (/^\s*(#graphql\s*)?mutation\b/.test(query)) {
          throw new Error(DRY_RUN_BLOCKED);
        }
        return realTarget.graphql(query, options);
      },
      refresh: realTarget.refresh ? () => realTarget.refresh() : undefined,
    };
  }
  const progress = runProgress({ rows: saved?.rows, save: dryRun ? null : saved?.save, sleep });
  const counters = { created: 0, updated: 0, skipped: 0, failed: 0, ...progress.at.counts };
  // the item being worked on: { key, label, noted, making, doubt, made, skipped }
  //   doubt  an interrupted part of this run had begun to write it
  //   made   … and was creating it, after not finding it on this store
  let item = null;
  const createdInRun = (node) => madeSince(node?.createdAt, startedAt);
  if (progress.on) {
    // Before the first write for an item: note that it was begun, so that after
    // a restart it is known which single item may be half done. And what an
    // earlier write created is recorded for Undo before the next one is sent.
    const realTarget = target;
    target = {
      graphql: async (query, options) => {
        if (/^\s*(#graphql\s*)?mutation\b/.test(query)) {
          // only a write for the item itself: see lib/item-writes.js
          const kind = item && writeKind(currentType, query);
          const makes = kind === "makes";
          if (kind && (!item.noted || (makes && !item.making))) {
            progress.set(makes ? { g: item.key, m: item.key } : { g: item.key });
            item.noted = await progress.flush();
            item.making = makes && item.noted;
            // stock written but not noted could be written again after a restart
            if (!item.noted && currentType === "inventory") throw new Error("the progress of this run couldn't be saved, so nothing was changed");
          }
          await saveCreated();
        }
        return realTarget.graphql(query, options);
      },
      refresh: realTarget.refresh ? () => realTarget.refresh() : undefined,
    };
  }
  // per-type consumed counters — only items actually CREATED consume quota;
  // duplicates that are skipped and failed attempts cost nothing.
  const consumed = {};
  types.forEach((t) => (consumed[t] = 0));

  // true while the current type still has quota left
  const hasQuota = (type) => {
    if (shouldStop()) return false;
    const limit = limits[type];
    if (limit == null || limit === Infinity) return true;
    return (consumed[type] || 0) < limit;
  };
  // record one successfully created item of the current type
  // (billed once the item is noted as done, so never a second time by a run
  // that goes on after a restart)
  const unbilled = [];
  const consume = (type) => {
    consumed[type] = (consumed[type] || 0) + 1;
    if (item && progress.on) unbilled.push(type);
    else onConsume(type);
  };

  // images inside texts (lib/text-images.js), and how many texts still show
  // one from the source store's files
  const inTexts = textImageCopier({ gql, source, target, links: mediaLinks, sleep, shouldStop });
  let textImages = 0;
  let textsKept = 0;
  // the plan's monthly limit left items uncopied: said in the run's summary
  let limitReached = progress.limit;
  // the orchestrator tracks the current type so each runner checks its own quota
  let currentType = null;
  const ctx = {
    source,
    target,
    // A stopped run ends through the quota checks; don't report it as quota.
    onLog: (msg) => {
      const quota = /^Quota reached/.test(msg);
      if (quota && shouldStop()) return;
      if (quota) limitReached = true;
      if (quota) progress.set({ l: 1 });
      onLog(msg);
    },
    counters,
    // The HTML with its images copied to this store. existing: the item is on
    // this store already (nothing is uploaded for one that won't be created).
    // → undefined when the text of an existing item has to stay as it is: its
    // images couldn't be settled, and with the source's addresses it would be
    // worse than what is there
    moveTextImages: async (html, existing) => {
      if (dryRun || !html || (!existing && (shouldStop() || !hasQuota(currentType)))) return html;
      const r = await inTexts.move(html);
      if (existing && r.unsure) {
        textsKept++;
        return undefined;
      }
      if (r.left) textImages++;
      return r.html;
    },
    // The images of the next items' texts, copied and waited for together.
    // isHere(item): is it on this store already? (asked only for items with such
    // images, when it matters: one that is skipped needs none)
    prepareTexts: async (items, textOf, isHere) => {
      if (dryRun || shouldStop()) return;
      await settle(); // the uploads below aren't the item before's
      try {
        const texts = [];
        let room = ctx.quotaLeft(currentType);
        const ask = mode !== "sync" || room < items.length;
        for (const x of items) {
          if (ctx.isDone(x.id) || !(await inTexts.shows(textOf(x)))) continue;
          if (ask) {
            const here = await isHere(x);
            if (here ? mode !== "sync" : room-- <= 0) continue;
          }
          texts.push(textOf(x));
        }
        if (texts.length) await inTexts.prepare(texts);
      } catch {
        /* each text is looked at again on its own */
      }
    },
    // ── for going on after a restart ──
    // At the start of each item: false when an interrupted part of this run is
    // done with it. Otherwise it counts as done when the next one starts.
    next: async (key, label = "") => {
      await settle();
      const k = `${currentType}|${itemKey(key)}`;
      if (progress.done.has(k)) return false;
      item = { key: k, label, noted: false, making: false, doubt: progress.begun === k, made: progress.making === k, skipped: counters.skipped };
      return true;
    },
    isDone: (key) => progress.done.has(`${currentType}|${itemKey(key)}`),
    // the restart came while this item was being written
    inDoubt: () => !!item?.doubt,
    // … while it was being created, and `node` appeared on this store since the
    // run began: proof enough that it is this run's own
    madeByRun: (node) => !!item?.made && createdInRun(node),
    createdInRun,
    // No item is being worked on: call it before a write between two items.
    closeItem: settle,
    // the same, for an item that isn't the one being worked on
    wasCutOff: (key) => progress.begun === `${currentType}|${itemKey(key)}`,
    // it comes again later in this run
    postpone: () => {
      item = null;
    },
    // in doubt, found on this store and complete: this run's own work
    countAsCreated: (name) => {
      counters.created++;
      consume(currentType);
      onLog(`✓ ${name} — was being copied when the server restarted; it is complete`);
    },
    notes: progress.notes,
    note: progress.note,
    mode,
    productQuery,
    hasQuota: () => hasQuota(currentType),
    // In migrate mode, exhausting quota ends the module — there is nothing left
    // to do. In sync mode updates cost nothing, so keep scanning the remaining
    // source items to update the ones that already exist; only creates are
    // withheld (guard the create path with canCreate()).
    stopOnQuota: () => shouldStop() || (!hasQuota(currentType) && mode !== "sync"),
    canCreate: () => !dryRun && hasQuota(currentType),
    // creates still allowed for a given type (the late reference pass runs
    // after every step, so currentType is not the type it writes)
    quotaLeft: (type) => {
      if (dryRun || shouldStop()) return 0;
      const limit = limits[type];
      if (limit == null || limit === Infinity) return Infinity;
      return Math.max(0, limit - (consumed[type] || 0));
    },
    consumeAs: (type, gid) => {
      consume(type);
      if (gid) {
        onCreated(gid);
        ctx._createdSet.add(gid);
      }
    },
    notCreated: (name) => {
      if (dryRun) {
        counters.created++;
        onLog(`• Would create: ${name}`);
      } else {
        counters.skipped++;
        if (!shouldStop()) limitReached = true;
        if (limitReached) progress.set({ l: 1 });
        onLog(`↪︎ Skipped (quota reached, not created): ${name}`);
      }
    },
    saveCreated,
    // record a created item for Undo without counting it against quota
    // (a market's catalog, a company's price list...)
    record: (gid) => {
      if (gid && !dryRun) {
        onCreated(gid);
        ctx._createdSet.add(gid);
      }
    },
    // gid: what was created, so the run can be undone later
    consume: (gid) => {
      consume(currentType);
      if (gid) {
        onCreated(gid);
        ctx._createdSet.add(gid);
      }
    },
    // what this run created, so the reference pass only edits those (migrate)
    _createdSet: new Set((saved?.created || []).flatMap((gid) => [gid, gid.split("?")[0]])),
    // dry run: "Would create" items count as here for later steps' checks
    ...makeDryRunPlan(dryRun),
    shouldStop,
    setType: (t) => {
      currentType = t;
    },
    dryRun,
    types,
    pairingKey,
    isCreatedItem,
    mediaLinks,
    productLinks,
    recentCreatedItems,
    options: options || {},
    priceRule: ruleIsActive(priceRule) ? priceRule : null,
    priceDecimals: 2,
    backup: null,
  };
  if (onBackup && mode === "sync") ctx.backup = makeBackupRecorder(ctx, onBackup);
  if (ctx.priceRule && types.includes("products")) {
    // Rounded in the TARGET store's currency (JPY has no cents).
    try {
      const d = await gql(target, Q_SHOP_UNITS);
      ctx.priceDecimals = currencyDecimals(d?.shop?.currencyCode);
    } catch {
      /* keep 2 decimals */
    }
  }

  // NOTE: theme migration was removed deliberately. It needs the `read_themes`
  // scope, which this app does not request, so every run logged an access-denied
  // error and copied nothing. `templateSuffix` values still migrate with
  // products/collections/pages/articles; they simply resolve against whatever
  // theme the merchant already has on the target.

  const ordered = RUN_ORDER.filter((t) => types.includes(t));
  // Per-type created/updated/skipped/failed, taken as the delta across each
  // module's run. The 88 places that bump `counters` stay untouched: only the
  // orchestrator knows which type is executing, and it already serialises them
  // one module at a time, so before/after subtraction attributes every count
  // correctly without threading a type through every runner.
  const statsByType = {};
  if (productQuery && types.includes("products")) {
    onLog(`Only copying products matching: ${productQuery}`);
  }
  // Prices, discounts, gift cards and orders are copied as the same numbers,
  // so a store in another currency has to hear it before anything is written.
  const MONEY_TYPES = ["products", "discounts", "giftCards", "orders", "shipping", "markets", "b2b"];
  if (ordered.some((t) => MONEY_TYPES.includes(t))) {
    const cur = await currencyDiffers(ctx);
    if (cur) {
      onLog(`⚠ The source store sells in ${cur.source} and this store in ${cur.target}. Prices, discount amounts, gift card balances and order totals are copied as the same numbers, not converted. Set this store's currency first (Settings › General) if it should match.`);
    }
  }
  // What is kept in memory for the end of the run, in the saved progress too.
  ctx._pendingRefs = progress.refs;
  ctx._deferredMetaobjects = new Map(progress.deferred.map((x) => [x.label, x]));
  let refsSaved = progress.refs.length;
  const deferredSaved = new Set(ctx._deferredMetaobjects.keys());
  const keepForLater = () => {
    progress.add("r", ctx._pendingRefs.slice(refsSaved));
    refsSaved = ctx._pendingRefs.length;
    progress.add("d", [...ctx._deferredMetaobjects.values()].filter((x) => !deferredSaved.has(x.label)));
    for (const k of ctx._deferredMetaobjects.keys()) deferredSaved.add(k);
  };
  // The item before is done: noted, then billed.
  async function settle() {
    const was = item;
    if (was?.doubt && was.made && mode === "migrate" && counters.skipped > was.skipped) {
      // it is on this store because this run put it there
      const what = ONE_WRITE[currentType];
      counters.skipped--;
      if (what) {
        counters[what]++;
        consume(currentType);
        onLog(`  ↻ ${was.label || "That one"} was being copied when the server restarted, so it counts as ${what === "created" ? "created by this run (Undo may leave it on this store)" : "updated by this run"}`);
      } else {
        counters.failed++;
        onLog(`✕ ${was.label || "The last item"} was being copied when the server restarted. It is on this store, but parts of it may be missing: compare it with the source store, or delete it here and run this again.`);
      }
    }
    item = null;
    if (was) {
      progress.add("k", [was.key]);
      progress.set({ c: { ...counters } });
      keepForLater();
      if (was.noted || unbilled.length || progress.due()) await progress.flush();
    }
    for (const t of unbilled.splice(0)) onConsume(t);
  }
  for (const t of ordered) {
    if (shouldStop()) break;
    if (progress.ended[t]) {
      statsByType[t] = progress.ended[t];
      continue;
    }
    currentType = t;
    const goesOn = progress.at.type === t;
    onLog(`── ${t.toUpperCase()} ──${goesOn && progress.done.size ? " going on behind the last finished item" : ""}`);
    const before = (goesOn && progress.at.base) || { ...counters };
    if (!goesOn) progress.set({ t, b: before, c: { ...counters } });
    let moduleFailed = false;
    try {
      await RUNNERS[t](ctx);
    } catch (err) {
      if (err?.stopped) {
        /* the merchant pressed Stop: said once, below */
      } else if (countsAsModuleFailure(err, dryRun)) {
        // a whole step that stopped is a failure: the run ends "partial"
        moduleFailed = true;
        counters.failed++;
        onLog(`✕ ${t} module failed: ${String(err.message).slice(0, 160)}`);
      } else {
        // the dry run's write guard stopped this step: not a failure
        onLog(`• ${t}: the preview stops here — this step would write to the store next.`);
      }
    }
    await settle();
    statsByType[t] = typeStats(before, counters, moduleFailed);
    if (shouldStop()) break;
    keepForLater();
    if (ctx._shopKeysNew && t === "metafields") progress.note("shopKeys", [[...ctx._shopKeysNew], [...ctx._shopKeysWritten]]);
    progress.set({ e: { [t]: statsByType[t] }, c: { ...counters } });
    await progress.flush();
  }

  // References that pointed at items a later step copied (S3): link them now
  // that every step has run.
  currentType = "references";
  if (!shouldStop()) {
    try {
      if (!ctx._shopKeysNew && progress.notes.shopKeys) [ctx._shopKeysNew, ctx._shopKeysWritten] = progress.notes.shopKeys.map((x) => new Set(x));
      await retryPendingReferences(ctx);
    } catch (err) {
      counters.failed++;
      onLog(`✕ Linking references failed: ${String(err.message).slice(0, 160)}`);
    }
  }
  await settle();

  if (inTexts.copied()) {
    onLog(`✓ ${inTexts.copied()} image(s) shown inside descriptions, pages or posts were copied into this store's Files, and the texts use them. Undo leaves them in Files.`);
  }
  if (textsKept) {
    onLog(`⚠ ${textsKept} text(s) already on this store were left as they are: their images couldn't be copied or looked up just now, and the new text would have shown the source store's files. Everything else of those items was updated. The next sync tries again.`);
  }
  if (textImages) {
    onLog(`⚠ ${textImages} description(s), page(s) or post(s) show images that couldn't be copied and are still loaded from the source store's files. They work while that store is open; before you close it, choose those images from Files on this store (see Manual steps).`);
  }

  const stopped = shouldStop();
  if (stopped) onLog("Stopped — everything copied before this point stays on the store.");

  const total =
    counters.created + counters.updated + counters.skipped + counters.failed;

  const consumedTotal = Object.values(consumed).reduce((a, b) => a + b, 0);

  return {
    ...counters,
    stopped,
    limitReached,
    total,
    consumed: consumedTotal,
    consumedByType: consumed, // { products: 5, collections: 3, ... }
    // { products: { created, updated, skipped, failed }, collections: {…} }
    statsByType,
    summary: `${counters.created} created · ${counters.updated} updated · ${counters.skipped} skipped · ${counters.failed} failed`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
//  PREVIEW (counts only — no writes)
// ═════════════════════════════════════════════════════════════════════════════
// Only these have a *Count field on QueryRoot (verified against the 2026-10
// schema). files, menus, metaobjects, metafields and blogPosts have none —
// blogsCount exists but counts blogs, not the articles this app migrates — so
// they are reported as "counted during the run" rather than a bogus number.
const COUNT_QUERIES = {
  products: `#graphql
  { productsCount(limit: null) { count } }`,
  collections: `#graphql
  { collectionsCount(limit: null) { count } }`,
  pages: `#graphql
  { pagesCount(limit: null) { count } }`,
  discounts: `#graphql
  { discountNodesCount(limit: null) { count } }`,
  redirects: `#graphql
  { urlRedirectsCount(limit: null) { count } }`,
  orders: `#graphql
  { ordersCount(limit: null) { count } }`,
  customers: `#graphql
  { customersCount(limit: null) { count } }`,
  locations: `#graphql
  { locationsCount(limit: null) { count } }`,
  b2b: `#graphql
  { companiesCount(limit: null) { count } }`,
  // enabled cards with a balance left: the ones a copy would issue (expired
  // ones are also skipped by the copy, so the source count can be a little high)
  giftCards: `#graphql
  { giftCardsCount(query: "status:enabled balance_status:full_or_partial", limit: null) { count } }`,
};

// Types without a *Count field: counted by listing (they are small lists).
const Q_COUNT_MARKETS = `#graphql
  query CountMarkets($cursor: String) {
    markets(first: 100, after: $cursor, type: REGION) {
      pageInfo { hasNextPage endCursor }
      edges { node { id } }
    }
  }`;
const Q_COUNT_SPGS = `#graphql
  query CountSPGs($cursor: String) {
    sellingPlanGroups(first: 100, after: $cursor, query: "app_id:ALL") {
      pageInfo { hasNextPage endCursor }
      edges { node { id } }
    }
  }`;
const COUNT_LISTS = {
  // [source query, root, target query (optional)]
  markets: [Q_COUNT_MARKETS, "markets"],
  sellingPlans: [Q_COUNT_SPGS, "sellingPlanGroups"],
};

export async function previewCounts({ source, target, types }) {
  const result = {};
  for (const t of types) {
    if (t === "shipping") {
      // market-driven stores keep shipping on markets, not in profiles
      try {
        result[t] = {
          source: await shippingCount(source),
          target: await shippingCount(target, { isTarget: true }),
        };
      } catch {
        result[t] = { source: null, target: null, note: "unavailable" };
      }
    } else if (COUNT_LISTS[t]) {
      try {
        const [q, root, tq = q] = COUNT_LISTS[t];
        result[t] = {
          source: (await fetchAll(source, q, root)).length,
          target: (await fetchAll(target, tq, root)).length,
        };
      } catch {
        result[t] = { source: null, target: null, note: "unavailable" };
      }
    } else if (COUNT_QUERIES[t]) {
      try {
        const s = await gql(source, COUNT_QUERIES[t]);
        const key = Object.keys(s)[0];
        const tg = await gql(target, COUNT_QUERIES[t]);
        result[t] = {
          source: s[key]?.count ?? 0,
          target: tg[key]?.count ?? 0,
        };
      } catch {
        // Most likely a missing scope (orders/customers need Protected
        // Customer Data approval). Say so instead of showing a bare dash.
        result[t] = { source: null, target: null, note: "unavailable" };
      }
    } else {
      result[t] = { source: null, target: null, note: "counted during run" };
    }
  }
  return result;
}
