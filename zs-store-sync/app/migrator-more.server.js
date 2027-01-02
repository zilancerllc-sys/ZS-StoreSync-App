// ─────────────────────────────────────────────────────────────────────────────
//  ZS Store Sync & Backup — phase 2 data types
//
//  Locations, shipping (delivery profiles / zones / rates), markets (regions,
//  currency, languages, price lists), B2B (companies, locations, contacts,
//  catalogs) and selling plan groups. Same rules as the rest of the engine:
//  duplicates are found live on the target, every create sits behind
//  ctx.canCreate() (so dry runs list what would be created), every created gid
//  is reported for Undo, and anything Shopify won't let us copy gets a plain
//  report line instead of a silent skip.
//
//  Pure mapping lives in app/lib/{locations,shipping,markets,b2b,selling-plans}-core.js.
// ─────────────────────────────────────────────────────────────────────────────
import {
  gql,
  sleep,
  fetchAll,
  errText,
  NEEDS_PERMISSION,
  metafieldsInput,
  targetCustomerIdByEmail,
  targetVariantsWithSku,
} from "./migrator.server.js";
import { locationSkipReason, findTargetLocation, locationAddInput, pickupInput } from "./lib/locations-core.js";
import { onlySkuHit } from "./lib/sku-match.js";
import { zoneInput, mapLocationIds, carrierKey, variantKeys, newZoneId } from "./lib/shipping-core.js";
import {
  optionCreateInput,
  optionKey,
  optionName,
  inputKey,
  findTargetMarket,
  marketForZone,
  splitCountryCodes,
  zoneMarketSkipReason,
  zoneMethodsToOptions,
  marketToZoneInput,
  optionUndoGid,
  createdOptionId,
} from "./lib/market-shipping-core.js";
import {
  COPYABLE_MARKET_TYPES,
  findExistingMarket,
  marketCreateInput,
  webPresenceKey,
  webPresenceInput,
  priceListInput,
  fixedPricesInput,
} from "./lib/markets-core.js";
import {
  companyInput,
  companyLocationInput,
  findExistingCompany,
  roleIdByName,
} from "./lib/b2b-core.js";
import { sellingPlanGroupInput, groupKey, needsBillingApp } from "./lib/selling-plans-core.js";

const lc = (s) => String(s || "").trim().toLowerCase();
const short = (err) => String(err?.message || err).slice(0, 140);
const nodes = (conn) => conn?.nodes || [];

// Run a mutation → { data, errs } (errs = userErrors of the root field)
async function mutate(ctx, query, variables, root) {
  const data = await gql(ctx.target, query, variables);
  return { data: data?.[root], errs: data?.[root]?.userErrors || [] };
}

// A module whose scope a store hasn't approved yet says so once and stops.
function permissionStop(ctx, err, what) {
  if (NEEDS_PERMISSION.test(err?.message || "")) {
    ctx.onLog(`⚠ ${what} can't be copied yet — open ZS Store Sync & Backup on both stores to approve the new permission.`);
    return true;
  }
  return false;
}

// ── shared lookups ───────────────────────────────────────────────────────────
const Q_TARGET_VARIANTS_BY_HANDLE = `#graphql
  query MoreTV($handle: String!) {
    productByHandle: productByIdentifier(identifier: { handle: $handle }) {
      id
      variants(first: 250) { pageInfo { hasNextPage endCursor } nodes { id title sku } }
    }
  }`;

// A product can have up to 2048 variants: the rest after the first 250.
const Q_TARGET_MORE_VARIANTS = `#graphql
  query MoreTVPage($id: ID!, $cursor: String) {
    product(id: $id) { variants(first: 250, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id title sku } } }
  }`;

async function targetProduct(ctx, handle) {
  ctx._tp = ctx._tp || new Map();
  if (!ctx._tp.has(handle)) {
    const d = await gql(ctx.target, Q_TARGET_VARIANTS_BY_HANDLE, { handle });
    const p = d?.productByHandle || null;
    let conn = p?.variants;
    for (let pages = 0; p && conn?.pageInfo?.hasNextPage && nodes(conn).length && pages < 20; pages++) {
      const more = (await gql(ctx.target, Q_TARGET_MORE_VARIANTS, { id: p.id, cursor: conn.pageInfo.endCursor }))?.product?.variants;
      p.variants.nodes.push(...nodes(more));
      conn = more;
    }
    ctx._tp.set(handle, p);
  }
  return ctx._tp.get(handle);
}

// source variant { title sku product { handle } } → target variant id
async function targetVariantId(ctx, v) {
  const h = v?.product?.handle;
  if (h) {
    const p = await targetProduct(ctx, h);
    const list = nodes(p?.variants);
    // SKU first: titles can repeat or differ between stores, a SKU is exact
    const hit = (v.sku && onlySkuHit(list, v.sku)) || list.find((x) => x.title === v.title);
    if (hit) return hit.id;
    // the product is here without this variant: another product with the same
    // SKU isn't it
    if (p) return null;
  }
  if (v?.sku) {
    const ids = await targetVariantsWithSku(ctx, v.sku);
    return ids.length === 1 ? ids[0] : null;
  }
  return null;
}

const Q_LOCATIONS_ALL = `#graphql
  query MoreLocations($cursor: String) {
    locations(first: 100, after: $cursor, includeInactive: true) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name isActive } }
    }
  }`;

async function locationLists(ctx) {
  if (!ctx._locLists) {
    const s = await fetchAll(ctx.source, Q_LOCATIONS_ALL, "locations");
    const t = await fetchAll(ctx.target, Q_LOCATIONS_ALL, "locations");
    ctx._locLists = { source: s.filter((l) => l.isActive), target: t.filter((l) => l.isActive) };
  }
  return ctx._locLists;
}

// Copy metafields onto an item this run created (markets, companies...).
const M_METAFIELDS_SET = `#graphql
  mutation MoreMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id }
      userErrors { field message }
    }
  }`;

async function copyMetafieldsTo(ctx, sourceNode, ownerId, label) {
  const list = await metafieldsInput(ctx, sourceNode);
  for (let i = 0; i < list.length; i += 25) {
    const batch = list.slice(i, i + 25).map((m) => ({ ...m, ownerId }));
    const { errs } = await mutate(ctx, M_METAFIELDS_SET, { metafields: batch }, "metafieldsSet");
    if (errs.length) ctx.onLog(`  ⚠ Some metafields of ${label} weren't copied — ${errText(errs)}`);
  }
}

const MF = `metafields(first: 50) { pageInfo { hasNextPage endCursor } edges { node { namespace key type value } } }`;

// ═════════════════════════════════════════════════════════════════════════════
//  LOCATIONS
//  Missing locations are created by name with the same address, "fulfils
//  online orders" setting, local pickup and metafields. Shopify's plan limit on
//  locations still applies; locations run by a fulfilment app are reported.
// ═════════════════════════════════════════════════════════════════════════════
const Q_SOURCE_LOCATIONS = `#graphql
  query MoreSourceLocations($cursor: String) {
    locations(first: 50, after: $cursor, includeLegacy: true) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id name isActive isFulfillmentService fulfillsOnlineOrders
        address { address1 address2 city countryCode provinceCode zip phone }
        localPickupSettingsV2 { pickupTime instructions }
        ${MF}
      } }
    }
  }`;

const Q_TARGET_PICKUP = `#graphql
  query MoreTargetPickup($cursor: String) {
    locations(first: 100, after: $cursor, includeInactive: true) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name isActive localPickupSettingsV2 { pickupTime } } }
    }
  }`;

const M_LOCATION_ADD = `#graphql
  mutation MoreLocationAdd($input: LocationAddInput!) {
    locationAdd(input: $input) {
      location { id name }
      userErrors { field message code }
    }
  }`;

const M_PICKUP_ENABLE = `#graphql
  mutation MorePickup($localPickupSettings: DeliveryLocationLocalPickupEnableInput!) {
    locationLocalPickupEnable(localPickupSettings: $localPickupSettings) {
      localPickupSettings { pickupTime }
      userErrors { field message }
    }
  }`;

export async function migrateLocations(ctx) {
  const { source, target, onLog, counters } = ctx;
  let src;
  let tgt;
  try {
    src = await fetchAll(source, Q_SOURCE_LOCATIONS, "locations");
    tgt = await fetchAll(target, Q_TARGET_PICKUP, "locations");
  } catch (err) {
    if (permissionStop(ctx, err, "Locations")) return;
    throw err;
  }
  onLog(`Total ${src.length} location(s) on the source store, ${tgt.length} here.`);

  for (const loc of src) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping locations.");
      break;
    }
    if (!(await ctx.next(loc.id, loc.name))) continue;
    const skip = locationSkipReason(loc);
    if (skip) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${loc.name} — ${skip}`);
      continue;
    }
    const existing = findTargetLocation(loc, tgt);
    if (existing) {
      counters.skipped++;
      onLog(`↪︎ Exists: ${loc.name}`);
      const pickup = pickupInput(loc, existing.id);
      if (pickup && !existing.localPickupSettingsV2 && !ctx.dryRun) {
        try {
          const { errs } = await mutate(ctx, M_PICKUP_ENABLE, { localPickupSettings: pickup }, "locationLocalPickupEnable");
          if (!errs.length) onLog(`  ↻ Local pickup turned on for ${loc.name}`);
          else onLog(`  ⚠ Local pickup for ${loc.name} — ${errText(errs)}`);
        } catch (err) {
          onLog(`  ⚠ Local pickup for ${loc.name} — ${short(err)}`);
        }
      }
      continue;
    }
    const built = locationAddInput(loc, await metafieldsInput(ctx, loc));
    if (built.skip) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${loc.name} — ${built.skip}`);
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`location ${loc.name}`);
      continue;
    }
    try {
      const { data, errs } = await mutate(ctx, M_LOCATION_ADD, { input: built.input }, "locationAdd");
      if (errs.length) {
        counters.failed++;
        const limit = errs.some((e) => /limit/i.test(`${e.code} ${e.message}`));
        onLog(
          `✕ ${loc.name} — ${errText(errs)}${limit ? " (this store's Shopify plan has no more location slots; upgrade the plan or deactivate a location here)" : ""}`,
        );
        continue;
      }
      const id = data?.location?.id;
      counters.created++;
      ctx.consume(id);
      tgt.push({ id, name: loc.name, isActive: true });
      ctx._locLists = null;
      onLog(`✓ Location: ${loc.name}`);
      const pickup = pickupInput(loc, id);
      if (pickup) {
        const r = await mutate(ctx, M_PICKUP_ENABLE, { localPickupSettings: pickup }, "locationLocalPickupEnable");
        if (r.errs.length) onLog(`  ⚠ Local pickup for ${loc.name} — ${errText(r.errs)}`);
        else onLog(`  ✓ Local pickup turned on`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${loc.name} — ${short(err)}`);
    }
    await sleep(200);
  }
  onLog("  Stock isn't moved by this step — run Stock levels after Locations.");
}

// ═════════════════════════════════════════════════════════════════════════════
//  SHIPPING (delivery profiles, location groups, zones, rates)
//
//  General profile: zones the target's general profile doesn't have yet (by
//  name) are added to the location group holding the same locations.
//  Custom profiles: created by name with their products (matched by handle and
//  variant title / SKU), locations (by name), zones and rates. Carrier-
//  calculated rates are linked to the carrier with the same name on this store.
// ═════════════════════════════════════════════════════════════════════════════
const Q_PROFILE_LIST = `#graphql
  query MoreProfiles($cursor: String) {
    deliveryProfiles(first: 25, after: $cursor, merchantOwnedOnly: true) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name default } }
    }
  }`;

// This store's side lists every profile, not only merchant-owned ones: a
// profile this app created on an earlier run is owned by the app, so a
// merchantOwnedOnly list here missed it and every re-run created it again.
const Q_TARGET_PROFILE_LIST = `#graphql
  query MoreTargetProfiles($cursor: String) {
    deliveryProfiles(first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name default } }
    }
  }`;

const SHIPPING_METHOD_FIELDS = `
                name description active
                rateProvider {
                  __typename
                  ... on DeliveryRateDefinition { price { amount currencyCode } }
                  ... on DeliveryParticipant {
                    carrierService { id name formattedName }
                    fixedFee { amount currencyCode }
                    percentageOfRateFee adaptToNewServicesFlag
                    participantServices { name active }
                  }
                }
                methodConditions {
                  field operator
                  conditionCriteria {
                    __typename
                    ... on MoneyV2 { amount currencyCode }
                    ... on Weight { unit value }
                  }
                }`;
const SHIPPING_ZONE_FIELDS = `
            zone { id name countries { code { countryCode restOfWorld } provinces { code } } }
            methodDefinitions(first: 25) {
              pageInfo { hasNextPage endCursor }
              nodes { ${SHIPPING_METHOD_FIELDS} }
            }`;

const Q_PROFILE_DETAIL = `#graphql
  query MoreProfile($id: ID!) {
    deliveryProfile(id: $id) {
      id name default
      profileLocationGroups {
        locationGroup { id locations(first: 50) { nodes { id name } } }
        locationGroupZones(first: 25) {
          pageInfo { hasNextPage endCursor }
          edges { cursor }
          nodes { ${SHIPPING_ZONE_FIELDS} }
        }
      }
    }
  }`;

// a location group with more than 25 zones: the rest of them
const Q_PROFILE_MORE_ZONES = `#graphql
  query MoreProfileZones($id: ID!, $groupId: ID!, $cursor: String) {
    deliveryProfile(id: $id) {
      profileLocationGroups(locationGroupId: $groupId) {
        locationGroupZones(first: 25, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          edges { cursor }
          nodes { ${SHIPPING_ZONE_FIELDS} }
        }
      }
    }
  }`;

// a zone with more than 25 rates: the rest, reached through the zone before it
const Q_PROFILE_MORE_METHODS = `#graphql
  query MoreProfileMethods($id: ID!, $groupId: ID!, $zoneAfter: String, $cursor: String) {
    deliveryProfile(id: $id) {
      profileLocationGroups(locationGroupId: $groupId) {
        locationGroupZones(first: 1, after: $zoneAfter) {
          nodes {
            methodDefinitions(first: 25, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes { ${SHIPPING_METHOD_FIELDS} }
            }
          }
        }
      }
    }
  }`;

// A delivery profile with every zone and every rate (the detail query reads
// the first 25 of each, which dropped the rest on big profiles).
async function readProfileDetail(admin, id) {
  const p = (await gql(admin, Q_PROFILE_DETAIL, { id }))?.deliveryProfile;
  if (!p) return p;
  for (const g of p.profileLocationGroups || []) {
    const zones = g.locationGroupZones;
    if (!zones) continue;
    zones.nodes = zones.nodes || [];
    zones.edges = zones.edges || [];
    let cursor = zones.pageInfo?.hasNextPage ? zones.pageInfo.endCursor : null;
    for (let pages = 0; cursor && pages < 40; pages++) {
      const more = (await gql(admin, Q_PROFILE_MORE_ZONES, { id, groupId: g.locationGroup.id, cursor }))?.deliveryProfile
        ?.profileLocationGroups?.[0]?.locationGroupZones;
      zones.nodes.push(...nodes(more));
      zones.edges.push(...(more?.edges || []));
      cursor = more?.pageInfo?.hasNextPage && nodes(more).length ? more.pageInfo.endCursor : null;
    }
    for (let i = 0; i < zones.nodes.length; i++) {
      const md = zones.nodes[i].methodDefinitions;
      let mcursor = md?.pageInfo?.hasNextPage ? md.pageInfo.endCursor : null;
      const zoneAfter = i > 0 ? zones.edges[i - 1]?.cursor : null;
      if (mcursor && i > 0 && !zoneAfter) mcursor = null; // can't reach this zone again
      for (let pages = 0; mcursor && pages < 40; pages++) {
        const more = (
          await gql(admin, Q_PROFILE_MORE_METHODS, { id, groupId: g.locationGroup.id, zoneAfter, cursor: mcursor })
        )?.deliveryProfile?.profileLocationGroups?.[0]?.locationGroupZones?.nodes?.[0]?.methodDefinitions;
        md.nodes.push(...nodes(more));
        mcursor = more?.pageInfo?.hasNextPage && nodes(more).length ? more.pageInfo.endCursor : null;
      }
    }
  }
  return p;
}

const Q_PROFILE_ITEMS = `#graphql
  query MoreProfileItems($id: ID!, $cursor: String) {
    deliveryProfile(id: $id) {
      profileItems(first: 8, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { product { id handle } variants(first: 100) { pageInfo { hasNextPage } nodes { title sku } } }
      }
    }
  }`;

// (8 items × 100 variants keeps the query under Shopify's cost limit.)
// A profile item lists at most the first 100 of its variants; for a product
// with more, its variants are read from the product and kept when they are in
// this profile.
const Q_PRODUCT_PROFILE_VARIANTS = `#graphql
  query MoreProductProfileVariants($id: ID!, $cursor: String) {
    product(id: $id) {
      variants(first: 250, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { title sku deliveryProfile { id } }
      }
    }
  }`;

async function profileItemVariants(ctx, item, profileId) {
  if (!item?.variants?.pageInfo?.hasNextPage || !item.product?.id) return nodes(item?.variants);
  const out = [];
  let cursor = null;
  for (let pages = 0; pages < 20; pages++) {
    const conn = (await gql(ctx.source, Q_PRODUCT_PROFILE_VARIANTS, { id: item.product.id, cursor }))?.product?.variants;
    for (const v of nodes(conn)) if (v.deliveryProfile?.id === profileId) out.push(v);
    cursor = conn?.pageInfo?.hasNextPage && nodes(conn).length ? conn.pageInfo.endCursor : null;
    if (!cursor) break;
  }
  return out.length ? out : nodes(item.variants);
}

const Q_CARRIERS = `#graphql
  query MoreCarriers { carrierServices(first: 50) { nodes { id name formattedName active } } }`;

const Q_SHOP_CURRENCY = `#graphql
  query MoreShopCurrency { shop { id currencyCode } }`;

const M_PROFILE_CREATE = `#graphql
  mutation MoreProfileCreate($profile: DeliveryProfileInput!) {
    deliveryProfileCreate(profile: $profile) {
      profile { id name }
      userErrors { field message }
    }
  }`;

const M_PROFILE_UPDATE = `#graphql
  mutation MoreProfileUpdate($id: ID!, $profile: DeliveryProfileInput!) {
    deliveryProfileUpdate(id: $id, profile: $profile) {
      profile { id }
      userErrors { field message }
    }
  }`;

// target profile → [{ groupId, locationIds:Set, zones:[{id,name}] }]
function groupsOf(profile) {
  return (profile?.profileLocationGroups || []).map((g) => ({
    groupId: g.locationGroup.id,
    locationIds: new Set(nodes(g.locationGroup.locations).map((l) => l.id)),
    zones: nodes(g.locationGroupZones).map((z) => z.zone),
  }));
}

// rates keep their amounts; when the stores use different currencies they are
// written in this store's currency and the log says so
function retargetCurrency(zone, currency) {
  const fix = (m) => (m?.currencyCode ? { ...m, currencyCode: currency } : m);
  for (const md of zone.methodDefinitionsToCreate || []) {
    if (md.rateDefinition) md.rateDefinition.price = fix(md.rateDefinition.price);
    if (md.participant?.fixedFee) md.participant.fixedFee = fix(md.participant.fixedFee);
    for (const pc of md.priceConditionsToCreate || []) pc.criteria = fix(pc.criteria);
  }
}

async function profileVariantIds(ctx, profileId) {
  const ids = [];
  let missing = 0;
  let cursor = null;
  do {
    const d = await gql(ctx.source, Q_PROFILE_ITEMS, { id: profileId, cursor });
    const conn = d?.deliveryProfile?.profileItems;
    for (const item of nodes(conn)) {
      for (const v of await profileItemVariants(ctx, item, profileId)) {
        const id = await targetVariantId(ctx, { ...v, product: item.product });
        if (id) ids.push(id);
        else missing++;
      }
    }
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return { ids, missing };
}

async function migrateShippingLegacy(ctx) {
  const { source, target, onLog, counters } = ctx;
  let list;
  let targetList;
  let carriers = new Map();
  let sourceCurrency;
  let targetCurrency;
  try {
    list = await fetchAll(source, Q_PROFILE_LIST, "deliveryProfiles");
    targetList = await fetchAll(target, Q_TARGET_PROFILE_LIST, "deliveryProfiles");
    sourceCurrency = (await gql(source, Q_SHOP_CURRENCY))?.shop?.currencyCode;
    targetCurrency = (await gql(target, Q_SHOP_CURRENCY))?.shop?.currencyCode;
  } catch (err) {
    if (permissionStop(ctx, err, "Shipping")) return;
    throw err;
  }
  try {
    for (const c of nodes((await gql(target, Q_CARRIERS))?.carrierServices)) {
      if (c.active) carriers.set(carrierKey(c), c.id);
    }
  } catch {
    carriers = new Map();
  }
  const currencyDiffers = sourceCurrency && targetCurrency && sourceCurrency !== targetCurrency;
  if (currencyDiffers) {
    onLog(`⚠ The source store sells in ${sourceCurrency} and this store in ${targetCurrency}: rate amounts are copied as the same numbers in ${targetCurrency}. Check them after the run.`);
  }
  const { source: srcLocs, target: tgtLocs } = await locationLists(ctx);
  const oneToOne = srcLocs.length === 1 && tgtLocs.length === 1;
  onLog(`Total ${list.length} shipping profile(s) found.`);

  for (const p of list) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping shipping.");
      break;
    }
    if (ctx.isDone(p.id)) continue; // made before a restart
    let sp;
    try {
      sp = await readProfileDetail(source, p.id);
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${p.name} — couldn't read it: ${short(err)}`);
      continue;
    }
    const label = p.default ? `General profile` : `profile "${p.name}"`;
    const tp = p.default ? targetList.find((x) => x.default) : targetList.find((x) => !x.default && lc(x.name) === lc(p.name));
    let tDetail = null;
    if (tp) {
      try {
        tDetail = await readProfileDetail(target, tp.id);
      } catch (err) {
        counters.failed++;
        onLog(`✕ ${label} — couldn't read it on this store: ${short(err)}`);
        continue;
      }
    }

    // build each source location group's zones
    const groups = [];
    for (const g of sp?.profileLocationGroups || []) {
      const names = nodes(g.locationGroup.locations).map((l) => l.name);
      const { ids, missing } = mapLocationIds(names, tgtLocs, { oneToOne });
      if (missing.length) onLog(`  ⚠ ${label}: no location named ${missing.join(", ")} here — copy Locations first`);
      const zones = [];
      for (const z of nodes(g.locationGroupZones)) {
        const built = zoneInput(z.zone, nodes(z.methodDefinitions), { carriers });
        for (const s of built.skipped) onLog(`  ⚠ ${label} › ${z.zone.name}: rate ${s} — not copied`);
        if (currencyDiffers) retargetCurrency(built.input, targetCurrency);
        zones.push(built.input);
      }
      groups.push({ ids, zones });
    }

    if (!tDetail) {
      // a new custom profile
      if (!ctx.canCreate()) {
        ctx.notCreated(`shipping ${label}`);
        continue;
      }
      await ctx.next(p.id, `Shipping ${label}`);
      const { ids: variantIds, missing } = await profileVariantIds(ctx, p.id);
      if (missing) onLog(`  ⚠ ${label}: ${missing} product variant(s) aren't on this store — copy Products first, then run Shipping again`);
      const profile = {
        name: p.name,
        locationGroupsToCreate: groups.filter((g) => g.ids.length).map((g) => ({ locations: g.ids, zonesToCreate: g.zones })),
      };
      if (variantIds.length) profile.variantsToAssociate = variantIds.slice(0, 250);
      try {
        const { data, errs } = await mutate(ctx, M_PROFILE_CREATE, { profile }, "deliveryProfileCreate");
        if (errs.length) {
          counters.failed++;
          onLog(`✕ ${label} — ${errText(errs)}`);
          continue;
        }
        const id = data?.profile?.id;
        counters.created++;
        ctx.consume(id);
        onLog(`✓ Shipping ${label}: ${profile.locationGroupsToCreate.reduce((n, g) => n + g.zonesToCreate.length, 0)} zone(s), ${variantIds.length} variant(s)`);
        for (let i = 250; i < variantIds.length; i += 250) {
          const r = await mutate(ctx, M_PROFILE_UPDATE, { id, profile: { variantsToAssociate: variantIds.slice(i, i + 250) } }, "deliveryProfileUpdate");
          if (r.errs.length) onLog(`  ⚠ ${label}: some variants weren't added — ${errText(r.errs)}`);
        }
      } catch (err) {
        counters.failed++;
        onLog(`✕ ${label} — ${short(err)}`);
      }
      await sleep(250);
      continue;
    }

    // an existing profile (General, or a custom one with the same name):
    // add only the zones it doesn't have yet
    if (ctx.wasCutOff(p.id)) {
      counters.failed++;
      onLog(`✕ Shipping ${label} was being copied when the server restarted. It is on this store, but some of its products may be missing: compare it with the source store.`);
    }
    let tGroups = groupsOf(tDetail);
    let added = 0;
    for (const g of groups) {
      if (!g.ids.length) continue;
      // "already there" is per the target group these locations are in
      let tg = tGroups.find((x) => g.ids.some((id) => x.locationIds.has(id)));
      const have = new Set((tg?.zones || []).map((z) => lc(z.name)));
      const todo = [];
      for (const z of g.zones) {
        if (ctx.isDone(`${p.id}/${z.name}`)) continue;
        if (have.has(lc(z.name))) {
          await ctx.next(`${p.id}/${z.name}`, `${label} › zone ${z.name}`);
          counters.skipped++;
          onLog(`↪︎ Exists: ${label} › ${z.name}`);
        } else todo.push(z);
      }
      if (!todo.length) continue;
      // one zone per call, so one refused zone (e.g. a country already in
      // another zone) doesn't take the others down with it
      for (const z of todo) {
        // quota is checked right before each create: zones are only counted
        // once created, so a check while building the list lets them all through
        if (!ctx.canCreate()) {
          ctx.notCreated(`${label} › zone ${z.name}`);
          continue;
        }
        await ctx.next(`${p.id}/${z.name}`, `${label} › zone ${z.name}`);
        const one = tg
          ? { locationGroupsToUpdate: [{ id: tg.groupId, zonesToCreate: [z] }] }
          : { locationGroupsToCreate: [{ locations: g.ids, zonesToCreate: [z] }] };
        try {
          const { errs } = await mutate(ctx, M_PROFILE_UPDATE, { id: tDetail.id, profile: one }, "deliveryProfileUpdate");
          if (errs.length) {
            counters.failed++;
            onLog(`✕ ${label} › ${z.name} — ${errText(errs)}`);
            continue;
          }
          added++;
          counters.created++;
          // find the new zone's id for Undo: only an id that wasn't there
          // before, inside the group the zone went into — never a same-name
          // zone of the merchant's in another group
          const fresh = await readProfileDetail(target, tDetail.id);
          const freshGroups = groupsOf(fresh);
          const zoneId = newZoneId(tGroups, freshGroups, { groupId: tg?.groupId || null, locationIds: g.ids, name: z.name });
          const before = new Set(tGroups.map((x) => x.groupId));
          if (fresh) tGroups = freshGroups;
          ctx.consume(zoneId ? `${zoneId}?profile=${encodeURIComponent(tDetail.id)}` : null);
          onLog(`✓ ${label} › zone ${z.name} (${z.methodDefinitionsToCreate.length} rate(s))`);
          if (!tg) {
            // the call made a new location group: the next zones go into it
            tg =
              (fresh &&
                freshGroups.find((x) => !before.has(x.groupId) && g.ids.some((id) => x.locationIds.has(id)))) ||
              null;
            if (!tg) {
              const left = todo.length - todo.indexOf(z) - 1;
              if (left > 0) onLog(`  ⚠ ${label}: ${left} more zone(s) for these locations weren't added — run Shipping again to add them`);
              break;
            }
          }
        } catch (err) {
          counters.failed++;
          onLog(`✕ ${label} › ${z.name} — ${short(err)}`);
        }
        await sleep(200);
      }
    }
    if (!added && !p.default && ctx.mode === "sync" && !ctx.dryRun) {
      await ctx.closeItem();
      // keep product links of an existing custom profile current (a sync only:
      // Migrate leaves what is already on this store as it is)
      let why = "";
      try {
        const { ids } = await profileVariantIds(ctx, p.id);
        for (let i = 0; i < ids.length && !why; i += 250) {
          const r = await mutate(ctx, M_PROFILE_UPDATE, { id: tDetail.id, profile: { variantsToAssociate: ids.slice(i, i + 250) } }, "deliveryProfileUpdate");
          why = errText(r.errs);
        }
      } catch (err) {
        why = short(err);
      }
      if (why) onLog(`  ⚠ ${label}: its products weren't all linked to it — ${why}`);
    }
  }
  onLog("  Local delivery areas, packages and shipping label settings aren't open to apps — see Manual steps.");
}

// ═════════════════════════════════════════════════════════════════════════════
//  MARKET-DRIVEN SHIPPING
//
//  On a store that uses market-driven shipping (ShopFeatures.marketDrivenShipping,
//  Admin API 2026-07+) shipping options live on each market and Shopify ignores
//  the zones and rates of merchant-owned delivery profiles at checkout. So the
//  delivery-profile path above is only used when BOTH stores are still on the
//  legacy model; otherwise shipping is read from / written to Market.delivery:
//    both market-driven     → each market's options onto the market with the
//                             same handle / name (home market ↔ home market)
//    source legacy only     → General profile zones onto the market with
//                             exactly the zone's countries
//    this store legacy only → each market's options as a zone (named after the
//                             market) in this store's General profile
//  https://shopify.dev/docs/apps/build/orders-fulfillment/market-driven-shipping/upgrade-your-app
// ═════════════════════════════════════════════════════════════════════════════
const Q_SHOP_FEATURES = `#graphql
  query MoreShopFeatures { shop { currencyCode features { marketDrivenShipping } } }`;

const Q_SHIPPING_MARKETS = `#graphql
  query MoreShippingMarkets($cursor: String) {
    markets(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id name handle type status primary
        conditions { regionsCondition { regions(first: 250) { nodes { __typename ... on MarketRegionCountry { code } } } } }
      } }
    }
  }`;

const RATE_CONDITIONS = `conditions { collections(first: 10) { pageInfo { hasNextPage } nodes { handle } } originLocations(first: 10) { pageInfo { hasNextPage } nodes { name } } }`;
const MONEY = `amount currencyCode`;
const TRANSIT = `transitTimeMinSeconds transitTimeMaxSeconds`;

// Kept under Shopify's 1000-point single query cost limit.
const Q_MARKET_SHIPPING = `#graphql
  query MoreMarketShipping($id: ID!, $cursor: String) {
    market(id: $id) {
      id
      delivery {
        shipping {
          isEnabled
          optionDefinitions(first: 40, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename id currency description isActive
              freeDeliveryMinimumValue { ${MONEY} }
              ... on DeliveryFlatRateOptionDefinition {
                name
                rateGroups(first: 10) { pageInfo { hasNextPage } nodes { ${RATE_CONDITIONS} rate { price { ${MONEY} } ${TRANSIT} } } }
              }
              ... on DeliveryValueBasedOptionDefinition {
                name
                rateGroups(first: 5) { pageInfo { hasNextPage } nodes { ${RATE_CONDITIONS} rates(first: 10) { pageInfo { hasNextPage } nodes { minValue { ${MONEY} } maxValue { ${MONEY} } price { ${MONEY} } ${TRANSIT} } } } }
              }
              ... on DeliveryWeightBasedOptionDefinition {
                name
                rateGroups(first: 1) { pageInfo { hasNextPage } nodes { ${RATE_CONDITIONS} rates(first: 20) { pageInfo { hasNextPage } nodes { minWeight { unit value } maxWeight { unit value } price { ${MONEY} } ${TRANSIT} } } } }
              }
              ... on DeliveryCarrierCalculatedOptionDefinition {
                rateGroups(first: 1) { nodes {
                  ${RATE_CONDITIONS}
                  carrierService { id name formattedName }
                  absoluteAdjustment { ${MONEY} }
                  percentageAdjustment autoIncludeNewServices
                  serviceConfiguration { name status }
                } }
              }
            }
          }
        }
      }
    }
  }`;

const M_MARKET_SHIPPING_UPDATE = `#graphql
  mutation MoreMarketShippingUpdate($id: ID!, $input: MarketUpdateInput!) {
    marketUpdate(id: $id, input: $input) {
      market { id delivery { shipping { optionDefinitions(first: 100) { nodes { id } } } } }
      userErrors { field message }
    }
  }`;

const Q_COLLECTION_BY_HANDLE = `#graphql
  query MoreCollectionByHandle($handle: String!) { collectionByIdentifier(identifier: { handle: $handle }) { id } }`;

async function shopShipping(admin) {
  try {
    const d = await gql(admin, Q_SHOP_FEATURES);
    return { marketDriven: !!d?.shop?.features?.marketDrivenShipping, currency: d?.shop?.currencyCode };
  } catch (err) {
    if (NEEDS_PERMISSION.test(err?.message || "")) throw err;
    return { marketDriven: false, currency: null };
  }
}

export async function migrateShipping(ctx) {
  let src;
  let tgt;
  try {
    src = await shopShipping(ctx.source);
    tgt = await shopShipping(ctx.target);
  } catch (err) {
    if (permissionStop(ctx, err, "Shipping")) return;
    throw err;
  }
  if (!src.marketDriven && !tgt.marketDriven) return migrateShippingLegacy(ctx);
  try {
    return await migrateShippingMarkets(ctx, { src, tgt });
  } catch (err) {
    if (permissionStop(ctx, err, "Shipping")) return;
    throw err;
  }
}

const Q_MARKET_OPTION_COUNT = `#graphql
  query MoreMarketOptionCount($id: ID!) {
    market(id: $id) { delivery { shipping { optionDefinitionsCount { count } } } }
  }`;

// Preview count for the Shipping type: shipping profiles on a legacy store,
// shipping options across its markets on a market-driven store.
export async function shippingCount(admin, { isTarget = false } = {}) {
  const { marketDriven } = await shopShipping(admin);
  if (!marketDriven) return (await fetchAll(admin, isTarget ? Q_TARGET_PROFILE_LIST : Q_PROFILE_LIST, "deliveryProfiles")).length;
  let n = 0;
  for (const m of await fetchAll(admin, Q_SHIPPING_MARKETS, "markets")) {
    const d = await gql(admin, Q_MARKET_OPTION_COUNT, { id: m.id });
    n += d?.market?.delivery?.shipping?.optionDefinitionsCount?.count || 0;
  }
  return n;
}

// collection handles → this store's collection ids (looked up as needed)
async function collectionMap(ctx, options) {
  if (!ctx._colByHandle) ctx._colByHandle = new Map();
  const map = ctx._colByHandle;
  for (const opt of options) {
    for (const g of nodes(opt.rateGroups)) {
      for (const c of nodes(g.conditions?.collections)) {
        const h = lc(c.handle);
        if (!h || map.has(h)) continue;
        const d = await gql(ctx.target, Q_COLLECTION_BY_HANDLE, { handle: c.handle });
        map.set(h, d?.collectionByIdentifier?.id || null);
      }
    }
  }
  return new Map([...map].filter(([, id]) => id));
}

async function locationNameMap(ctx) {
  const { source: srcLocs, target: tgtLocs } = await locationLists(ctx);
  const map = new Map(tgtLocs.map((l) => [lc(l.name), l.id]));
  // two single-location stores map to each other whatever they are called
  if (srcLocs.length === 1 && tgtLocs.length === 1 && !map.has(lc(srcLocs[0].name))) {
    map.set(lc(srcLocs[0].name), tgtLocs[0].id);
  }
  return map;
}

async function targetCarriers(ctx) {
  const carriers = new Map();
  try {
    for (const c of nodes((await gql(ctx.target, Q_CARRIERS))?.carrierServices)) {
      if (c.active) carriers.set(carrierKey(c), c.id);
    }
  } catch {
    /* no carriers */
  }
  return carriers;
}

// every option of the market, all pages (re-runs must see every existing one)
async function marketShipping(admin, id) {
  const shipping = (await gql(admin, Q_MARKET_SHIPPING, { id }))?.market?.delivery?.shipping || null;
  const defs = shipping?.optionDefinitions;
  if (!defs) return shipping;
  defs.nodes = defs.nodes || [];
  let cursor = defs.pageInfo?.hasNextPage ? defs.pageInfo.endCursor : null;
  for (let pages = 0; cursor && pages < 50; pages++) {
    const more = (await gql(admin, Q_MARKET_SHIPPING, { id, cursor }))?.market?.delivery?.shipping?.optionDefinitions;
    defs.nodes.push(...nodes(more));
    cursor = more?.pageInfo?.hasNextPage && nodes(more).length ? more.pageInfo.endCursor : null;
  }
  return shipping;
}

// Add option inputs to one market of this store, one option per call so one
// refused option doesn't take the others down with it.
async function addMarketOptions(ctx, market, inputs, { label, enable } = {}) {
  const { onLog, counters } = ctx;
  let shipping = await marketShipping(ctx.target, market.id);
  const have = new Set(nodes(shipping?.optionDefinitions).map(optionKey));
  let first = !shipping;
  let added = 0;
  for (const input of inputs) {
    const key = inputKey(input);
    const name = input[Object.keys(input)[0]]?.name || "Carrier-calculated rates";
    if (have.has(key)) {
      counters.skipped++;
      onLog(`↪︎ Exists: ${label} › ${name}`);
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`${label} › shipping option ${name}`);
      continue;
    }
    const shippingInput = { optionDefinitionsToCreate: [input] };
    if (first) shippingInput.isEnabled = enable !== false;
    try {
      const before = new Set(nodes(shipping?.optionDefinitions).map((o) => o.id));
      const { data, errs } = await mutate(ctx, M_MARKET_SHIPPING_UPDATE, { id: market.id, input: { delivery: { shipping: shippingInput } } }, "marketUpdate");
      if (errs.length) {
        counters.failed++;
        onLog(`✕ ${label} › ${name} — ${errText(errs)}`);
        continue;
      }
      first = false;
      added++;
      counters.created++;
      have.add(key);
      // the new option is the id that wasn't there before, over the fully
      // read list (the mutation's own list stops at 100)
      let after = null;
      try {
        after = nodes((await marketShipping(ctx.target, market.id))?.optionDefinitions);
      } catch {
        after = null;
      }
      if (!after) after = nodes(data?.market?.delivery?.shipping?.optionDefinitions);
      const createdId = createdOptionId(before, after, key);
      ctx.consume(createdId ? optionUndoGid(createdId, market.id) : null);
      shipping = { optionDefinitions: { nodes: after } };
      onLog(`✓ ${label} › shipping option ${name}`);
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${label} › ${name} — ${short(err)}`);
    }
    await sleep(200);
  }
  return added;
}

const MANUAL_NOTE = "  Local delivery areas, packages and shipping label settings aren't open to apps — see Manual steps.";

async function migrateShippingMarkets(ctx, { src, tgt }) {
  const { source, target, onLog, counters } = ctx;
  const currency = tgt.currency || src.currency;
  // only amounts in the source store's own currency move to this store's;
  // an option priced in a market's local currency keeps that currency
  const sourceCurrency = src.currency || undefined;
  if (src.currency && tgt.currency && src.currency !== tgt.currency) {
    onLog(`⚠ The source store sells in ${src.currency} and this store in ${tgt.currency}: rates in ${src.currency} are copied as the same numbers in ${tgt.currency} (rates in a market's own currency keep it). Check them after the run.`);
  }
  const carriers = await targetCarriers(ctx);

  // ── both stores on market-driven shipping ──────────────────────────────────
  if (src.marketDriven && tgt.marketDriven) {
    onLog("Both stores use market-driven shipping: shipping options are copied market by market.");
    const sMarkets = await fetchAll(source, Q_SHIPPING_MARKETS, "markets");
    const tMarkets = await fetchAll(target, Q_SHIPPING_MARKETS, "markets");
    const locations = await locationNameMap(ctx);
    let withShipping = 0;
    for (const m of sMarkets) {
      if (ctx.stopOnQuota()) {
        onLog("Quota reached — stopping shipping.");
        break;
      }
      if (!(await ctx.next(m.id, `Shipping of market ${m.name}`))) continue;
      let shipping;
      try {
        shipping = await marketShipping(source, m.id);
      } catch (err) {
        counters.failed++;
        onLog(`✕ Market ${m.name} — couldn't read its shipping: ${short(err)}`);
        continue;
      }
      if (!shipping) continue; // inherits shipping from its parent market
      withShipping++;
      const tm = findTargetMarket(m, tMarkets);
      if (!tm) {
        counters.skipped++;
        onLog(`↪︎ Skipped shipping of market ${m.name} — no market with that name here; copy Markets first, then run Shipping again`);
        continue;
      }
      const options = nodes(shipping.optionDefinitions);
      const collections = await collectionMap(ctx, options);
      const inputs = [];
      for (const opt of options) {
        const built = optionCreateInput(opt, { collections, locations, carriers, currency, sourceCurrency });
        if (built.input) {
          for (const s of built.skipped || []) onLog(`  ⚠ Market ${m.name} › ${optionName(opt)}: ${s} — not copied`);
          inputs.push(built.input);
        } else {
          counters.skipped++;
          onLog(`  ⚠ Market ${m.name} › ${optionName(opt)}: ${built.skip} — not copied`);
        }
      }
      if (inputs.length) await addMarketOptions(ctx, tm, inputs, { label: `Market ${tm.name}`, enable: shipping.isEnabled });
    }
    onLog(`Total ${withShipping} market(s) with their own shipping found.`);
    onLog(MANUAL_NOTE);
    return;
  }

  // ── source on delivery profiles, this store on market-driven shipping ─────
  if (tgt.marketDriven) {
    onLog("This store uses market-driven shipping and the source store uses shipping profiles: the General profile's zones are copied onto the market with the same countries.");
    const list = await fetchAll(source, Q_PROFILE_LIST, "deliveryProfiles");
    const tMarkets = await fetchAll(target, Q_SHIPPING_MARKETS, "markets");
    const custom = list.filter((p) => !p.default);
    if (custom.length) {
      onLog(`  ⚠ ${custom.length} custom shipping profile(s) (${custom.map((p) => p.name).slice(0, 5).join(", ")}) give some products their own rates; under market-driven shipping that is a rate limited to a collection — set those up by hand in Settings › Markets.`);
    }
    const general = list.find((p) => p.default);
    if (!general) {
      onLog("No General shipping profile found on the source store.");
      return;
    }
    const sp = await readProfileDetail(source, general.id);
    // a country in more than one zone is split by provinces/states
    const splitCountries = splitCountryCodes(
      (sp?.profileLocationGroups || []).flatMap((g) => nodes(g.locationGroupZones).map((z) => z.zone)),
    );
    for (const g of sp?.profileLocationGroups || []) {
      for (const z of nodes(g.locationGroupZones)) {
        if (ctx.stopOnQuota()) {
          onLog("Quota reached — stopping shipping.");
          return;
        }
        if (!(await ctx.next(z.zone.id || z.zone.name, `Shipping zone ${z.zone.name}`))) continue;
        const partial = zoneMarketSkipReason(z.zone, { splitCountries });
        if (partial) {
          counters.skipped++;
          onLog(`↪︎ Skipped zone ${z.zone.name} — ${partial}`);
          continue;
        }
        const tm = marketForZone(z.zone, tMarkets, { splitCountries });
        if (!tm) {
          counters.skipped++;
          onLog(`↪︎ Skipped zone ${z.zone.name} — no market here has exactly its countries; copy Markets first or add the rates in Settings › Markets`);
          continue;
        }
        const { options, skipped } = zoneMethodsToOptions(nodes(z.methodDefinitions), { carriers, currency, sourceCurrency });
        for (const s of skipped) onLog(`  ⚠ Zone ${z.zone.name} › rate ${s} — not copied`);
        if (options.length) await addMarketOptions(ctx, tm, options, { label: `Market ${tm.name}` });
      }
    }
    onLog(MANUAL_NOTE);
    return;
  }

  // ── source on market-driven shipping, this store on delivery profiles ─────
  onLog("The source store uses market-driven shipping and this store uses shipping profiles: each market's options are copied as a zone in this store's General profile.");
  const sMarkets = await fetchAll(source, Q_SHIPPING_MARKETS, "markets");
  const tList = await fetchAll(target, Q_TARGET_PROFILE_LIST, "deliveryProfiles");
  const tp = tList.find((x) => x.default);
  const tDetail = tp ? await readProfileDetail(target, tp.id) : null;
  if (!tDetail) {
    counters.failed++;
    onLog("✕ This store has no General shipping profile to add the zones to.");
    return;
  }
  const tGroups = groupsOf(tDetail);
  const tg = tGroups[0];
  if (!tg) {
    counters.failed++;
    onLog("✕ This store's General shipping profile has no locations yet — add a location under Settings › Shipping and delivery first.");
    return;
  }
  const have = new Set(tGroups.flatMap((x) => x.zones).map((z) => lc(z.name)));
  for (const m of sMarkets) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping shipping.");
      break;
    }
    if (!(await ctx.next(m.id, `Shipping zone ${m.name}`))) continue;
    let shipping;
    try {
      shipping = await marketShipping(source, m.id);
    } catch (err) {
      counters.failed++;
      onLog(`✕ Market ${m.name} — couldn't read its shipping: ${short(err)}`);
      continue;
    }
    if (!shipping || !shipping.isEnabled) continue;
    // a profile zone holds amounts in this store's currency only
    for (const opt of nodes(shipping.optionDefinitions)) {
      if (opt.currency && currency && opt.currency !== currency && opt.currency !== sourceCurrency) {
        onLog(`  ⚠ Market ${m.name} › ${optionName(opt)}: priced in ${opt.currency}; a shipping profile zone takes ${currency}, so the amounts are copied as the same numbers in ${currency} — check them after the run`);
      }
    }
    const built = marketToZoneInput(m, nodes(shipping.optionDefinitions), { carriers, currency });
    for (const s of built.skipped) onLog(`  ⚠ Market ${m.name} › ${s} — not copied`);
    if (built.skip) {
      counters.skipped++;
      onLog(`↪︎ Skipped market ${m.name} — ${built.skip}`);
      continue;
    }
    if (!built.input.methodDefinitionsToCreate.length) continue;
    if (have.has(lc(built.input.name))) {
      counters.skipped++;
      onLog(`↪︎ Exists: General profile › ${built.input.name}`);
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`General profile › zone ${built.input.name}`);
      continue;
    }
    try {
      const profile = { locationGroupsToUpdate: [{ id: tg.groupId, zonesToCreate: [built.input] }] };
      const { errs } = await mutate(ctx, M_PROFILE_UPDATE, { id: tDetail.id, profile }, "deliveryProfileUpdate");
      if (errs.length) {
        counters.failed++;
        onLog(`✕ General profile › ${built.input.name} — ${errText(errs)}`);
        continue;
      }
      counters.created++;
      have.add(lc(built.input.name));
      const fresh = await readProfileDetail(target, tDetail.id);
      const zone = groupsOf(fresh).flatMap((x) => x.zones).find((x) => lc(x.name) === lc(built.input.name));
      ctx.consume(zone ? `${zone.id}?profile=${encodeURIComponent(tDetail.id)}` : null);
      onLog(`✓ General profile › zone ${built.input.name} (${built.input.methodDefinitionsToCreate.length} rate(s))`);
    } catch (err) {
      counters.failed++;
      onLog(`✕ General profile › ${built.input.name} — ${short(err)}`);
    }
    await sleep(200);
  }
  onLog(MANUAL_NOTE);
}

// ═════════════════════════════════════════════════════════════════════════════
//  CATALOGS + PRICE LISTS (used by Markets and B2B)
// ═════════════════════════════════════════════════════════════════════════════
const CATALOG_FIELDS = `
  id title status
  priceList { id name currency parent { adjustment { type value } settings { compareAtMode } } }
  publication { id autoPublish }`;

const Q_PRICE_LIST_PRICES = `#graphql
  query MorePrices($id: ID!, $cursor: String) {
    priceList(id: $id) {
      prices(first: 100, after: $cursor, originType: FIXED) {
        pageInfo { hasNextPage endCursor }
        nodes {
          price { amount currencyCode }
          compareAtPrice { amount currencyCode }
          variant { title sku product { handle } }
        }
      }
    }
  }`;

const Q_PUBLICATION_PRODUCTS = `#graphql
  query MorePubProducts($id: ID!, $cursor: String) {
    publication(id: $id) {
      products(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { handle }
      }
    }
  }`;

const M_PRICE_LIST_CREATE = `#graphql
  mutation MorePriceListCreate($input: PriceListCreateInput!) {
    priceListCreate(input: $input) {
      priceList { id }
      userErrors { field message }
    }
  }`;

const M_PRICE_LIST_DELETE = `#graphql
  mutation MorePriceListDelete($id: ID!) {
    priceListDelete(id: $id) {
      deletedId
      userErrors { field message }
    }
  }`;

const M_FIXED_PRICES_ADD = `#graphql
  mutation MoreFixedPrices($priceListId: ID!, $prices: [PriceListPriceInput!]!) {
    priceListFixedPricesAdd(priceListId: $priceListId, prices: $prices) {
      prices { price { amount } }
      userErrors { field message }
    }
  }`;

const M_CATALOG_CREATE = `#graphql
  mutation MoreCatalogCreate($input: CatalogCreateInput!) {
    catalogCreate(input: $input) {
      catalog { id }
      userErrors { field message }
    }
  }`;

const M_CATALOG_STATUS = `#graphql
  mutation MoreCatalogStatus($id: ID!, $input: CatalogUpdateInput!) {
    catalogUpdate(id: $id, input: $input) {
      catalog { id }
      userErrors { field message }
    }
  }`;

const Q_LOCATION_CATALOG_TITLES = `#graphql
  query MoreLocationCatalogTitles($cursor: String) {
    catalogs(first: 100, after: $cursor, type: COMPANY_LOCATION) { pageInfo { hasNextPage endCursor } nodes { id title status } }
  }`;

const M_CATALOG_CONTEXT = `#graphql
  mutation MoreCatalogContext($catalogId: ID!, $contextsToAdd: CatalogContextInput) {
    catalogContextUpdate(catalogId: $catalogId, contextsToAdd: $contextsToAdd) {
      catalog { id }
      userErrors { field message }
    }
  }`;

const M_PUBLICATION_CREATE = `#graphql
  mutation MorePublicationCreate($input: PublicationCreateInput!) {
    publicationCreate(input: $input) {
      publication { id }
      userErrors { field message }
    }
  }`;

const M_PUBLISH = `#graphql
  mutation MorePublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      userErrors { field message }
    }
  }`;

// → what is wrong with the copied prices, or null
async function copyFixedPrices(ctx, sourcePriceListId, targetPriceListId, label) {
  let cursor = null;
  let copied = 0;
  let missing = 0;
  let problem = null;
  do {
    const d = await gql(ctx.source, Q_PRICE_LIST_PRICES, { id: sourcePriceListId, cursor });
    const conn = d?.priceList?.prices;
    const keyToId = new Map();
    for (const p of nodes(conn)) {
      const id = await targetVariantId(ctx, p.variant);
      if (id) for (const k of variantKeys(p.variant)) keyToId.set(k, id);
    }
    const built = fixedPricesInput(nodes(conn), variantKeys, keyToId);
    missing += built.missing.length;
    if (built.prices.length) {
      const { errs } = await mutate(ctx, M_FIXED_PRICES_ADD, { priceListId: targetPriceListId, prices: built.prices }, "priceListFixedPricesAdd");
      if (errs.length) {
        problem = "some of its fixed prices weren't copied";
        ctx.onLog(`  ⚠ ${label}: some fixed prices weren't copied — ${errText(errs)}`);
      } else copied += built.prices.length;
    }
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  if (copied) ctx.onLog(`  ✓ ${copied} fixed price(s)`);
  if (missing) ctx.onLog(`  ⚠ ${label}: ${missing} fixed price(s) skipped — their products aren't on this store`);
  return problem;
}

// → what is wrong with the copied product list, or null
async function copyPublication(ctx, sourcePub, catalogId, label) {
  const { data, errs } = await mutate(
    ctx,
    M_PUBLICATION_CREATE,
    { input: { catalogId, autoPublish: !!sourcePub.autoPublish, defaultState: "EMPTY" } },
    "publicationCreate",
  );
  if (errs.length) {
    ctx.onLog(`  ⚠ ${label}: product list not copied — ${errText(errs)}`);
    return "its product list wasn't copied";
  }
  const publicationId = data?.publication?.id;
  let cursor = null;
  let added = 0;
  let missing = 0;
  do {
    const d = await gql(ctx.source, Q_PUBLICATION_PRODUCTS, { id: sourcePub.id, cursor });
    const conn = d?.publication?.products;
    for (const p of nodes(conn)) {
      const tp = await targetProduct(ctx, p.handle);
      if (!tp?.id) {
        missing++;
        continue;
      }
      const r = await mutate(ctx, M_PUBLISH, { id: tp.id, input: [{ publicationId }] }, "publishablePublish");
      if (!r.errs.length) added++;
      await sleep(60);
    }
    cursor = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  ctx.onLog(`  ✓ ${added} product(s) in the catalog${missing ? `, ${missing} not on this store yet` : ""}`);
  return null;
}

// → target catalog id, or null. context: { marketIds } | { companyLocationIds }
// Made as a draft and switched on last: without its price list customers would
// see the normal prices, without its product list every product.
async function copyCatalog(ctx, cat, context, label) {
  let priceListId = null;
  let problem = null;
  if (cat.priceList) {
    const { data, errs } = await mutate(
      ctx,
      M_PRICE_LIST_CREATE,
      { input: priceListInput(cat.priceList, `${cat.title} prices`) },
      "priceListCreate",
    );
    if (errs.length) {
      problem = "its prices weren't copied";
      ctx.onLog(`  ⚠ ${label}: price list not copied — ${errText(errs)}`);
    } else {
      priceListId = data?.priceList?.id;
    }
  }
  const live = (cat.status || "ACTIVE") === "ACTIVE";
  const input = { title: cat.title, status: live ? "DRAFT" : cat.status, context };
  if (priceListId) input.priceListId = priceListId;
  const { data, errs } = await mutate(ctx, M_CATALOG_CREATE, { input }, "catalogCreate");
  if (errs.length) {
    ctx.onLog(`  ✕ ${label}: catalog "${cat.title}" — ${errText(errs)}`);
    ctx.counters.failed++;
    if (priceListId) await gql(ctx.target, M_PRICE_LIST_DELETE, { id: priceListId }).catch(() => {});
    return null;
  }
  const catalogId = data?.catalog?.id;
  ctx.record(catalogId);
  ctx.onLog(`  ✓ Catalog "${cat.title}"${priceListId ? ` with price list (${cat.priceList.parent?.adjustment?.type === "PERCENTAGE_INCREASE" ? "+" : "−"}${cat.priceList.parent?.adjustment?.value ?? 0}%, ${cat.priceList.currency})` : ""}`);
  let stopped = null;
  try {
    if (priceListId) problem = (await copyFixedPrices(ctx, cat.priceList.id, priceListId, label)) || problem;
    if (cat.publication?.id) problem = (await copyPublication(ctx, cat.publication, catalogId, label)) || problem;
  } catch (err) {
    if (err?.stopped) stopped = err;
    problem = `its prices or products weren't all copied (${short(err)})`;
  }
  if (live && !problem) {
    try {
      const r = await mutate(ctx, M_CATALOG_STATUS, { id: catalogId, input: { status: "ACTIVE" } }, "catalogUpdate");
      if (r.errs.length) problem = `it couldn't be switched on (${errText(r.errs)})`;
    } catch (err) {
      problem = `it couldn't be switched on (${short(err)})`;
    }
  }
  if (live && problem) leftAsDraft(ctx, cat, catalogId, label, problem);
  if (stopped) throw stopped;
  return catalogId;
}

function leftAsDraft(ctx, cat, id, label, problem) {
  ctx.note?.("drafts", [...(ctx.notes?.drafts || []), id]);
  ctx.counters.failed++;
  ctx.onLog(`  ✕ ${label}: catalog "${cat.title}" is left as a draft, so customers don't see it — ${problem}. Check its products and prices in Shopify admin, then set it to Active (see Manual steps).`);
}

const M_CATALOG_DELETE = `#graphql
  mutation MoreCatalogDelete($id: ID!) {
    catalogDelete(id: $id, deleteDependentResources: true) { deletedId userErrors { field message } }
  }`;

// A catalog with the source catalog's title that is already here. One this run
// was still filling when the server restarted is removed, to be made again in
// full. Any other draft is named and left as it is: the merchant may have
// switched it off, and one a run couldn't finish was counted as failed then.
// → is it here (nothing more to do)?
async function catalogIsHere(ctx, cat, here, label) {
  if (!here) return false;
  const live = (cat.status || "ACTIVE") === "ACTIVE";
  if (!live || here.status !== "DRAFT" || ctx.dryRun) return true;
  if (ctx.inDoubt() && ctx._createdSet.has(here.id) && !ctx.notes.drafts?.includes(here.id)) {
    const { errs } = await mutate(ctx, M_CATALOG_DELETE, { id: here.id }, "catalogDelete").catch((err) => ({ errs: [{ message: short(err) }] }));
    if (!errs.length) return false;
    leftAsDraft(ctx, cat, here.id, label, `the server restarted while it was being copied (${errText(errs)})`);
  } else {
    const copied = ctx._createdSet.has(here.id) || (await ctx.isCreatedItem?.(here.id).catch(() => false));
    ctx.onLog(`  ⚠ ${label}: catalog "${cat.title}" is a draft on this store and active on the source, so customers here don't see it. It was left as it is.${copied ? " If you didn't switch it off yourself, check its products and prices, then set it to Active." : ""}`);
  }
  return true;
}

// ═════════════════════════════════════════════════════════════════════════════
//  MARKETS
//  Region markets: countries, currency settings, tax / duty display, language
//  subfolders (web presences) and catalogs with their price list adjustment,
//  fixed prices and product list. The source's home market is left to the
//  target's own home market.
// ═════════════════════════════════════════════════════════════════════════════
const Q_MARKET_LIST = `#graphql
  query MoreMarkets($cursor: String) {
    markets(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name handle type status primary } }
    }
  }`;

const Q_MARKET_DETAIL = `#graphql
  query MoreMarket($id: ID!) {
    market(id: $id) {
      id name handle status type
      conditions {
        conditionTypes
        regionsCondition { regions(first: 250) { nodes { __typename ... on MarketRegionCountry { code } } } }
      }
      currencySettings { baseCurrency { currencyCode manualRate } localCurrencies roundingEnabled }
      priceInclusions { inclusiveTaxPricingStrategy inclusiveDutiesPricingStrategy adaptivePricingEnabled }
      webPresences(first: 10) {
        nodes { id subfolderSuffix domain { host } defaultLocale { locale } alternateLocales { locale } }
      }
      catalogs(first: 5) { pageInfo { hasNextPage endCursor } nodes { ${CATALOG_FIELDS} } }
      ${MF}
    }
  }`;

const Q_MARKET_CATALOGS = `#graphql
  query MoreMarketCatalogs($id: ID!, $cursor: String) {
    market(id: $id) { catalogs(first: 25, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ${CATALOG_FIELDS} } } }
  }`;

// A market's catalogs past the first 5 the detail query reads.
async function sourceMarketDetail(ctx, id) {
  const sm = (await gql(ctx.source, Q_MARKET_DETAIL, { id }))?.market;
  if (sm?.catalogs?.pageInfo?.hasNextPage) {
    sm.catalogs = { nodes: await pageNodes(ctx.source, Q_MARKET_CATALOGS, { id }, (d) => d?.market?.catalogs, sm.catalogs) };
  }
  return sm;
}

const Q_WEB_PRESENCES = `#graphql
  query MoreWebPresences($cursor: String) {
    webPresences(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id subfolderSuffix domain { host } } }
    }
  }`;

const Q_LOCALES = `#graphql
  query MoreLocales { shopLocales { locale } }`;

const M_WEB_PRESENCE_CREATE = `#graphql
  mutation MoreWebPresenceCreate($input: WebPresenceCreateInput!) {
    webPresenceCreate(input: $input) {
      webPresence { id }
      userErrors { field message }
    }
  }`;

const M_MARKET_CREATE = `#graphql
  mutation MoreMarketCreate($input: MarketCreateInput!) {
    marketCreate(input: $input) {
      market { id name status }
      userErrors { field message }
    }
  }`;

const Q_MARKET_CATALOG_TITLES = `#graphql
  query MoreMarketCatalogTitles($id: ID!, $cursor: String) {
    market(id: $id) { catalogs(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id title status } } }
  }`;

// A market that is already here (or the home market) still gets the source
// market's catalogs it lacks, matched by title; nothing here is changed.
async function fillMarketCatalogs(ctx, sourceMarket, targetMarket) {
  if (!targetMarket?.id) return;
  try {
    const sm = await sourceMarketDetail(ctx, sourceMarket.id);
    const cats = nodes(sm?.catalogs);
    if (!cats.length) return;
    const tCats = await pageNodes(ctx.target, Q_MARKET_CATALOG_TITLES, { id: targetMarket.id }, (d) => d?.market?.catalogs);
    const have = new Map(tCats.map((c) => [lc(c.title), c]));
    const label = targetMarket.name || sourceMarket.name;
    for (const cat of cats) {
      if (await catalogIsHere(ctx, cat, have.get(lc(cat.title)), label)) continue;
      if (!ctx.canCreate()) {
        ctx.notCreated(`catalog ${cat.title} for ${label}`);
        continue;
      }
      await copyCatalog(ctx, cat, { marketIds: [targetMarket.id] }, label);
    }
  } catch (err) {
    ctx.onLog(`  ⚠ ${sourceMarket.name}: catalogs not checked — ${short(err)}`);
  }
}

export async function migrateMarkets(ctx) {
  const { source, target, onLog, counters } = ctx;
  let list;
  let tMarkets;
  let tPresences;
  let tLocales;
  try {
    list = await fetchAll(source, Q_MARKET_LIST, "markets");
    tMarkets = await fetchAll(target, Q_MARKET_LIST, "markets");
    tPresences = await fetchAll(target, Q_WEB_PRESENCES, "webPresences");
    tLocales = ((await gql(target, Q_LOCALES))?.shopLocales || []).map((l) => l.locale);
  } catch (err) {
    if (permissionStop(ctx, err, "Markets")) return;
    throw err;
  }
  onLog(`Total ${list.length} market(s) found.`);

  for (const m of list) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping markets.");
      break;
    }
    if (!(await ctx.next(m.id, `Market ${m.name}`))) continue;
    if (m.primary) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${m.name} — the source's home market; this store keeps its own`);
      await fillMarketCatalogs(ctx, m, tMarkets.find((t) => t.primary));
      continue;
    }
    if (!COPYABLE_MARKET_TYPES.has(m.type)) {
      counters.skipped++;
      onLog(`↪︎ Skipped ${m.name} — ${m.type === "COMPANY_LOCATION" ? "B2B market (copied with B2B)" : "point-of-sale / channel market, set it up here by hand"}`);
      continue;
    }
    const existingMarket = findExistingMarket(m, tMarkets);
    if (existingMarket) {
      const ours = ctx.inDoubt() && ctx.mode !== "sync" && ctx._createdSet.has(existingMarket.id);
      if (ours) {
        // made by this run just before a restart: what comes after it
        try {
          await copyMetafieldsTo(ctx, await sourceMarketDetail(ctx, m.id), existingMarket.id, `market ${m.name}`);
        } catch (err) {
          onLog(`  ⚠ ${m.name}: its metafields weren't copied — ${short(err)}`);
        }
        ctx.countAsCreated(`Market ${m.name}`);
      } else {
        counters.skipped++;
        onLog(`↪︎ Exists: ${m.name}`);
      }
      await fillMarketCatalogs(ctx, m, existingMarket);
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`market ${m.name}`);
      continue;
    }
    let sm;
    try {
      sm = await sourceMarketDetail(ctx, m.id);
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${m.name} — couldn't read it: ${short(err)}`);
      continue;
    }

    // languages / subfolders first, so the market can be created with them
    const webPresenceIds = [];
    for (const wp of nodes(sm?.webPresences)) {
      const key = webPresenceKey(wp);
      const have = tPresences.find((x) => webPresenceKey(x) === key);
      if (have) {
        webPresenceIds.push(have.id);
        continue;
      }
      const built = webPresenceInput(wp, tLocales);
      if (built.skip) {
        onLog(`  ⚠ ${m.name}: web address ${wp.subfolderSuffix ? `/${wp.subfolderSuffix}` : wp.domain?.host || ""} not copied — ${built.skip}`);
        continue;
      }
      try {
        const { data, errs } = await mutate(ctx, M_WEB_PRESENCE_CREATE, { input: built.input }, "webPresenceCreate");
        if (errs.length) {
          onLog(`  ⚠ ${m.name}: subfolder /${wp.subfolderSuffix} — ${errText(errs)}`);
          continue;
        }
        const id = data?.webPresence?.id;
        ctx.record(id);
        tPresences.push({ id, subfolderSuffix: wp.subfolderSuffix });
        webPresenceIds.push(id);
        onLog(`  ✓ Subfolder /${wp.subfolderSuffix} (${[built.input.defaultLocale, ...built.input.alternateLocales].join(", ")})`);
      } catch (err) {
        onLog(`  ⚠ ${m.name}: subfolder /${wp.subfolderSuffix} — ${short(err)}`);
      }
    }

    try {
      const input = marketCreateInput(sm, { webPresenceIds });
      const { data, errs } = await mutate(ctx, M_MARKET_CREATE, { input }, "marketCreate");
      if (errs.length) {
        counters.failed++;
        onLog(`✕ ${m.name} — ${errText(errs)}`);
        continue;
      }
      const id = data?.market?.id;
      counters.created++;
      ctx.consume(id);
      tMarkets.push({ id, name: m.name, handle: m.handle });
      const countries = input.conditions?.regionsCondition?.regions?.length || 0;
      onLog(`✓ Market ${m.name}: ${countries} countr${countries === 1 ? "y" : "ies"}${input.currencySettings ? `, ${input.currencySettings.baseCurrency}` : ""}${data?.market?.status === "DRAFT" && sm.status === "ACTIVE" ? " — saved as draft (another market here already covers one of its countries)" : ""}`);
      // the market exists now: a problem with its metafields or catalogs
      // (fixed prices, publication) is a warning, never a failed market too
      try {
        await copyMetafieldsTo(ctx, sm, id, `market ${m.name}`);
        for (const cat of nodes(sm.catalogs)) {
          await copyCatalog(ctx, cat, { marketIds: [id] }, m.name);
        }
      } catch (err) {
        onLog(`  ⚠ ${m.name}: created, but its catalogs/prices weren't all copied — ${short(err)}`);
      }
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${m.name} — ${short(err)}`);
    }
    await sleep(250);
  }
  onLog("  Market domains, POS location markets and market-specific translations aren't copied.");
}

// ═════════════════════════════════════════════════════════════════════════════
//  B2B (companies, company locations, contacts, roles, catalogs)
//  B2B needs Shopify Plus (or a development store) on both stores. Contacts
//  are linked to the customer with the same email on this store, so run
//  Customers first.
// ═════════════════════════════════════════════════════════════════════════════
const Q_SHOP_PLAN = `#graphql
  query MoreShopPlan { shop { plan { shopifyPlus partnerDevelopment publicDisplayName } } }`;

const Q_COMPANY_LIST = `#graphql
  query MoreCompanies($cursor: String) {
    companies(first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { id name externalId } }
    }
  }`;

const ADDRESS = `address1 address2 city countryCode firstName lastName phone recipient zip zoneCode`;

const Q_COMPANY_DETAIL = `#graphql
  query MoreCompany($id: ID!) {
    company(id: $id) {
      id name note externalId customerSince
      mainContact { customer { defaultEmailAddress { emailAddress } } }
      ${MF}
    }
  }`;

// A company's locations and contacts are read page by page (small pages keep
// each query under Shopify's cost limit); metafields past the first 10 are
// paged by metafieldsInput, catalogs and role assignments below.
const Q_COMPANY_LOCATIONS = `#graphql
  query MoreCompanyLocations($id: ID!, $cursor: String) {
    company(id: $id) {
      locations(first: 10, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id name phone locale note externalId
          shippingAddress { ${ADDRESS} }
          billingAddress { ${ADDRESS} }
          taxSettings { taxExempt taxExemptions taxRegistrationId }
          buyerExperienceConfiguration { checkoutToDraft editableShippingAddress paymentTermsTemplate { name } }
          catalogs(first: 5) { pageInfo { hasNextPage endCursor } nodes { ${CATALOG_FIELDS} } }
          metafields(first: 10) { pageInfo { hasNextPage endCursor } edges { node { namespace key type value } } }
        }
      }
    }
  }`;

const Q_LOCATION_CATALOGS = `#graphql
  query MoreCompanyLocationCatalogs($id: ID!, $cursor: String) {
    companyLocation(id: $id) {
      catalogs(first: 25, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ${CATALOG_FIELDS} } }
    }
  }`;

const Q_COMPANY_CONTACTS = `#graphql
  query MoreCompanyContacts($id: ID!, $cursor: String) {
    company(id: $id) {
      contacts(first: 5, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id title
          customer { defaultEmailAddress { emailAddress } }
          roleAssignments(first: 50) { pageInfo { hasNextPage endCursor } nodes { role { name } companyLocation { name } } }
        }
      }
    }
  }`;

const Q_CONTACT_ROLES = `#graphql
  query MoreCompanyContactRoles($id: ID!, $cursor: String) {
    companyContact(id: $id) {
      roleAssignments(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { role { name } companyLocation { name } } }
    }
  }`;

const Q_TARGET_COMPANY_PARTS = `#graphql
  query MoreCompanyParts($id: ID!) {
    company(id: $id) {
      contactRoles(first: 10) { nodes { id name } }
    }
  }`;

const Q_TARGET_COMPANY_LOCATIONS = `#graphql
  query MoreTargetCompanyLocations($id: ID!, $cursor: String) {
    company(id: $id) { locations(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id name } } }
  }`;

const Q_TARGET_COMPANY_CONTACTS = `#graphql
  query MoreTargetCompanyContacts($id: ID!, $cursor: String) {
    company(id: $id) {
      contacts(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { customer { defaultEmailAddress { emailAddress } } } }
    }
  }`;

// Every node of a nested connection, page by page. `pick` finds the
// connection in a response; `start` is a connection already read (its nodes
// are kept and paging goes on after it).
async function pageNodes(admin, query, variables, pick, start = null) {
  const out = start ? [...nodes(start)] : [];
  let cursor = start ? (start.pageInfo?.hasNextPage && nodes(start).length ? start.pageInfo.endCursor : null) : undefined;
  for (let pages = 0; cursor !== null && pages < 200; pages++) {
    const conn = pick(await gql(admin, query, { ...variables, cursor: cursor || null }));
    out.push(...nodes(conn));
    cursor = conn?.pageInfo?.hasNextPage && nodes(conn).length ? conn.pageInfo.endCursor : null;
  }
  return out;
}

// Source company → { locations, contacts }, every page of each.
async function sourceCompanyParts(ctx, companyId) {
  const locations = await pageNodes(ctx.source, Q_COMPANY_LOCATIONS, { id: companyId }, (d) => d?.company?.locations);
  for (const l of locations) {
    if (l.catalogs?.pageInfo?.hasNextPage) {
      l.catalogs = { nodes: await pageNodes(ctx.source, Q_LOCATION_CATALOGS, { id: l.id }, (d) => d?.companyLocation?.catalogs, l.catalogs) };
    }
  }
  const contacts = await pageNodes(ctx.source, Q_COMPANY_CONTACTS, { id: companyId }, (d) => d?.company?.contacts);
  for (const ct of contacts) {
    if (ct.roleAssignments?.pageInfo?.hasNextPage) {
      ct.roleAssignments = {
        nodes: await pageNodes(ctx.source, Q_CONTACT_ROLES, { id: ct.id }, (d) => d?.companyContact?.roleAssignments, ct.roleAssignments),
      };
    }
  }
  return { locations, contacts };
}

// A company that is already here is left as it is; what the source has and
// this one lacks (locations by name, contacts by email) is listed so it isn't
// missed silently.
async function reportExistingCompanyGaps(ctx, c, targetCompanyId) {
  try {
    const { locations, contacts } = await sourceCompanyParts(ctx, c.id);
    const tLocs = await pageNodes(ctx.target, Q_TARGET_COMPANY_LOCATIONS, { id: targetCompanyId }, (d) => d?.company?.locations);
    const tContacts = await pageNodes(ctx.target, Q_TARGET_COMPANY_CONTACTS, { id: targetCompanyId }, (d) => d?.company?.contacts);
    const haveLoc = new Set(tLocs.map((l) => lc(l.name)));
    const haveEmail = new Set(tContacts.map((x) => lc(x.customer?.defaultEmailAddress?.emailAddress)).filter(Boolean));
    const missingLocs = locations.filter((l) => !haveLoc.has(lc(l.name))).map((l) => l.name);
    const missingContacts = contacts.filter((x) => {
      const e = lc(x.customer?.defaultEmailAddress?.emailAddress);
      return e && !haveEmail.has(e);
    }).length;
    if (missingLocs.length) {
      ctx.onLog(`  ⚠ ${c.name}: ${missingLocs.length} location(s) not on this store's company (${missingLocs.slice(0, 5).join(", ")}${missingLocs.length > 5 ? ", …" : ""}) — add them in Customers › Companies`);
    }
    if (missingContacts) {
      ctx.onLog(`  ⚠ ${c.name}: ${missingContacts} contact(s) not on this store's company — add them in Customers › Companies`);
    }
  } catch (err) {
    ctx.onLog(`  ⚠ ${c.name}: its locations and contacts weren't compared — ${short(err)}`);
  }
}

const Q_PAYMENT_TERMS = `#graphql
  query MoreTerms { paymentTermsTemplates { id name } }`;

const M_COMPANY_CREATE = `#graphql
  mutation MoreCompanyCreate($input: CompanyCreateInput!) {
    companyCreate(input: $input) {
      company { id }
      userErrors { field message code }
    }
  }`;

const M_COMPANY_LOCATION_CREATE = `#graphql
  mutation MoreCompanyLocationCreate($companyId: ID!, $input: CompanyLocationInput!) {
    companyLocationCreate(companyId: $companyId, input: $input) {
      companyLocation { id name }
      userErrors { field message }
    }
  }`;

const M_ASSIGN_CONTACT = `#graphql
  mutation MoreAssignContact($companyId: ID!, $customerId: ID!) {
    companyAssignCustomerAsContact(companyId: $companyId, customerId: $customerId) {
      companyContact { id }
      userErrors { field message }
    }
  }`;

const M_ASSIGN_ROLES = `#graphql
  mutation MoreAssignRoles($companyContactId: ID!, $rolesToAssign: [CompanyContactRoleAssign!]!) {
    companyContactAssignRoles(companyContactId: $companyContactId, rolesToAssign: $rolesToAssign) {
      userErrors { field message }
    }
  }`;

const M_MAIN_CONTACT = `#graphql
  mutation MoreMainContact($companyId: ID!, $companyContactId: ID!) {
    companyAssignMainContact(companyId: $companyId, companyContactId: $companyContactId) {
      userErrors { field message }
    }
  }`;

export async function migrateB2B(ctx) {
  const { source, target, onLog, counters } = ctx;
  let tPlan;
  try {
    tPlan = (await gql(target, Q_SHOP_PLAN))?.shop?.plan;
  } catch {
    tPlan = null;
  }
  let list;
  try {
    list = await fetchAll(source, Q_COMPANY_LIST, "companies");
  } catch (err) {
    if (err.stopped) throw err;
    if (permissionStop(ctx, err, "B2B companies")) return;
    onLog(`⚠ The source store has no B2B companies to read (B2B needs Shopify Plus): ${short(err)}`);
    return;
  }
  if (!list.length) {
    onLog("No B2B companies on the source store.");
    return;
  }
  let tCompanies;
  try {
    tCompanies = await fetchAll(target, Q_COMPANY_LIST, "companies");
  } catch (err) {
    counters.skipped += list.length;
    onLog(`⚠ ${list.length} compan${list.length === 1 ? "y" : "ies"} not copied — this store can't use B2B (it needs Shopify Plus${tPlan?.publicDisplayName ? `; it is on ${tPlan.publicDisplayName}` : ""}). ${short(err)}`);
    return;
  }
  if (tPlan && !tPlan.shopifyPlus && !tPlan.partnerDevelopment) {
    onLog(`⚠ This store is on ${tPlan.publicDisplayName || "a plan without Plus"}. Shopify allows B2B companies only on Shopify Plus, so creating them may be refused.`);
  }
  let termsByName = new Map();
  try {
    termsByName = new Map(((await gql(target, Q_PAYMENT_TERMS))?.paymentTermsTemplates || []).map((t) => [lc(t.name), t.id]));
  } catch {
    /* payment terms left empty */
  }
  const catalogMap = new Map(); // source catalog id → target catalog id
  // company-location catalogs already on the target (an earlier run), by
  // title: a shared catalog is joined, not created a second time
  let tCatalogsByTitle = null;
  const targetCatalog = async (title) => {
    if (!tCatalogsByTitle) {
      tCatalogsByTitle = new Map();
      try {
        for (const tc of await pageNodes(target, Q_LOCATION_CATALOG_TITLES, {}, (d) => d?.catalogs)) {
          const k = lc(tc.title);
          if (k && !tCatalogsByTitle.has(k)) tCatalogsByTitle.set(k, tc);
        }
      } catch {
        /* none found: catalogs are created */
      }
    }
    return tCatalogsByTitle.get(lc(title)) || null;
  };
  // catalogs (shared catalogs are created once and extended)
  const copyCompanyCatalogs = async (c, locs, tLocs) => {
    for (const l of locs) {
      const tl = tLocs.get(lc(l.name));
      if (!tl) continue;
      const label = `${c.name} › ${l.name}`;
      for (const cat of nodes(l.catalogs)) {
        if (!catalogMap.has(cat.id)) {
          const here = await targetCatalog(cat.title);
          if (await catalogIsHere(ctx, cat, here, label)) catalogMap.set(cat.id, here.id);
          else tCatalogsByTitle.delete(lc(cat.title)); // gone, or made below
        }
        if (catalogMap.has(cat.id)) {
          const r = await mutate(ctx, M_CATALOG_CONTEXT, { catalogId: catalogMap.get(cat.id), contextsToAdd: { companyLocationIds: [tl] } }, "catalogContextUpdate");
          if (r.errs.length) onLog(`  ⚠ ${label}: catalog "${cat.title}" — ${errText(r.errs)}`);
          continue;
        }
        const id = await copyCatalog(ctx, cat, { companyLocationIds: [tl] }, label);
        if (id) catalogMap.set(cat.id, id);
      }
    }
  };
  // A company that is here already: its catalogs are left alone, except that
  // one still a draft is finished (made by this run before a restart) or named.
  const finishCompanyCatalogs = async (c, companyId) => {
    if (ctx.dryRun) return;
    try {
      const { locations: locs } = await sourceCompanyParts(ctx, c.id);
      const ours = ctx.inDoubt() && ctx._createdSet.has(companyId);
      if (!ours) {
        const told = new Set();
        for (const cat of locs.flatMap((l) => nodes(l.catalogs))) {
          if (catalogMap.has(cat.id) || told.has(cat.id)) continue;
          told.add(cat.id);
          const here = await targetCatalog(cat.title);
          if (here?.status === "DRAFT") await catalogIsHere(ctx, cat, here, c.name);
        }
        return;
      }
      const tLocs = await pageNodes(target, Q_TARGET_COMPANY_LOCATIONS, { id: companyId }, (d) => d?.company?.locations);
      await copyCompanyCatalogs(c, locs, new Map(tLocs.map((l) => [lc(l.name), l.id])));
    } catch (err) {
      onLog(`  ⚠ ${c.name}: its catalogs weren't compared — ${short(err)}`);
    }
  };
  onLog(`Total ${list.length} compan${list.length === 1 ? "y" : "ies"} found.`);

  for (const c of list) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping B2B.");
      break;
    }
    if (!(await ctx.next(c.id, `Company ${c.name}`))) continue;
    const existingCompany = findExistingCompany(c, tCompanies);
    if (existingCompany) {
      counters.skipped++;
      onLog(`↪︎ Exists: ${c.name}`);
      if (existingCompany.id) {
        await reportExistingCompanyGaps(ctx, c, existingCompany.id);
        await finishCompanyCatalogs(c, existingCompany.id);
      }
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`company ${c.name}`);
      continue;
    }
    let sc;
    let locs;
    let contacts;
    try {
      sc = (await gql(source, Q_COMPANY_DETAIL, { id: c.id }))?.company;
      if (!sc) throw new Error("not found");
      ({ locations: locs, contacts } = await sourceCompanyParts(ctx, c.id));
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${c.name} — couldn't read it: ${short(err)}`);
      continue;
    }
    try {
      const input = { company: companyInput(sc) };
      if (locs[0]) input.companyLocation = companyLocationInput(locs[0], { termsByName });
      const { data, errs } = await mutate(ctx, M_COMPANY_CREATE, { input }, "companyCreate");
      if (errs.length) {
        counters.failed++;
        onLog(`✕ ${c.name} — ${errText(errs)}`);
        continue;
      }
      const companyId = data?.company?.id;
      counters.created++;
      ctx.consume(companyId);
      tCompanies.push({ id: companyId, name: c.name, externalId: c.externalId });
      await copyMetafieldsTo(ctx, sc, companyId, c.name);

      const parts = (await gql(target, Q_TARGET_COMPANY_PARTS, { id: companyId }))?.company;
      const roles = nodes(parts?.contactRoles);
      const tLocs = new Map(
        (await pageNodes(target, Q_TARGET_COMPANY_LOCATIONS, { id: companyId }, (d) => d?.company?.locations)).map((l) => [lc(l.name), l.id]),
      );
      for (const l of locs.slice(1)) {
        const r = await mutate(ctx, M_COMPANY_LOCATION_CREATE, { companyId, input: companyLocationInput(l, { termsByName }) }, "companyLocationCreate");
        if (r.errs.length) onLog(`  ⚠ ${c.name} › ${l.name} — ${errText(r.errs)}`);
        else tLocs.set(lc(l.name), r.data?.companyLocation?.id);
      }
      onLog(`✓ Company ${c.name}: ${tLocs.size} location(s)`);
      for (const l of locs) {
        const tl = tLocs.get(lc(l.name));
        if (tl) await copyMetafieldsTo(ctx, l, tl, `${c.name} › ${l.name}`);
      }

      // contacts → existing customers by email
      const mainEmail = lc(sc.mainContact?.customer?.defaultEmailAddress?.emailAddress);
      let linked = 0;
      let missing = 0;
      for (const ct of contacts) {
        const email = ct.customer?.defaultEmailAddress?.emailAddress;
        if (!email) continue;
        // exactly this address: a search also finds similar ones
        const customerId = await targetCustomerIdByEmail(target, email);
        if (!customerId) {
          missing++;
          continue;
        }
        const a = await mutate(ctx, M_ASSIGN_CONTACT, { companyId, customerId }, "companyAssignCustomerAsContact");
        const contactId = a.data?.companyContact?.id;
        if (a.errs.length || !contactId) {
          onLog(`  ⚠ ${c.name}: a contact wasn't linked — ${errText(a.errs)}`);
          continue;
        }
        linked++;
        const rolesToAssign = nodes(ct.roleAssignments)
          .map((ra) => ({
            companyContactRoleId: roleIdByName(roles, ra.role?.name),
            companyLocationId: tLocs.get(lc(ra.companyLocation?.name)),
          }))
          .filter((r) => r.companyContactRoleId && r.companyLocationId);
        if (rolesToAssign.length) {
          const r = await mutate(ctx, M_ASSIGN_ROLES, { companyContactId: contactId, rolesToAssign }, "companyContactAssignRoles");
          if (r.errs.length) onLog(`  ⚠ ${c.name}: contact roles — ${errText(r.errs)}`);
        }
        if (mainEmail && lc(email) === mainEmail) {
          await mutate(ctx, M_MAIN_CONTACT, { companyId, companyContactId: contactId }, "companyAssignMainContact");
        }
      }
      if (linked) onLog(`  ✓ ${linked} contact(s) linked to their customers`);
      if (missing) onLog(`  ⚠ ${missing} contact(s) not linked — their customer isn't on this store yet. Copy Customers, then run B2B again for new companies.`);

      await copyCompanyCatalogs(c, locs, tLocs);
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${c.name} — ${short(err)}`);
    }
    await sleep(250);
  }
  onLog("  Store credit, staff assignments and vaulted payment methods of companies aren't copied.");
}

// ═════════════════════════════════════════════════════════════════════════════
//  SELLING PLAN GROUPS (subscriptions, pre-orders, try before you buy)
//
//  Plans copied by ZS Store Sync & Backup are owned by ZS Store Sync & Backup on this store, and
//  Shopify sends their subscription contracts and remaining-balance charges to
//  the owning app. ZS Store Sync & Backup doesn't bill renewals, so plans that charge
//  after checkout are only copied when the merchant ticks that they understand
//  (options.sellingPlansAck); one-time plans paid in full at checkout always
//  copy.
// ═════════════════════════════════════════════════════════════════════════════
const Q_SPG_LIST = `#graphql
  query MoreSPGs($cursor: String) {
    sellingPlanGroups(first: 50, after: $cursor, query: "app_id:ALL") {
      pageInfo { hasNextPage endCursor }
      edges { node { id name merchantCode appId } }
    }
  }`;

const POLICY_ANCHORS = `anchors { type day month cutoffDay }`;
const Q_SPG_DETAIL = `#graphql
  query MoreSPG($id: ID!) {
    sellingPlanGroup(id: $id) {
      id name merchantCode description options position
      sellingPlans(first: 31) {
        nodes {
          name description options position category
          inventoryPolicy { reserve }
          billingPolicy {
            __typename
            ... on SellingPlanRecurringBillingPolicy { interval intervalCount minCycles maxCycles ${POLICY_ANCHORS} }
            ... on SellingPlanFixedBillingPolicy {
              remainingBalanceChargeTrigger remainingBalanceChargeExactTime remainingBalanceChargeTimeAfterCheckout
              checkoutCharge {
                type
                value { __typename ... on MoneyV2 { amount } ... on SellingPlanCheckoutChargePercentageValue { percentage } }
              }
            }
          }
          deliveryPolicy {
            __typename
            ... on SellingPlanRecurringDeliveryPolicy { interval intervalCount cutoff intent preAnchorBehavior ${POLICY_ANCHORS} }
            ... on SellingPlanFixedDeliveryPolicy { cutoff fulfillmentTrigger fulfillmentExactTime fixedIntent: intent fixedPreAnchorBehavior: preAnchorBehavior ${POLICY_ANCHORS} }
          }
          pricingPolicies {
            __typename
            ... on SellingPlanFixedPricingPolicy {
              adjustmentType
              adjustmentValue { __typename ... on MoneyV2 { amount } ... on SellingPlanPricingPolicyPercentageValue { percentage } }
            }
            ... on SellingPlanRecurringPricingPolicy {
              adjustmentType afterCycle
              adjustmentValue { __typename ... on MoneyV2 { amount } ... on SellingPlanPricingPolicyPercentageValue { percentage } }
            }
          }
        }
      }
    }
  }`;

const Q_SPG_PRODUCTS = `#graphql
  query MoreSPGProducts($id: ID!, $cursor: String) {
    sellingPlanGroup(id: $id) {
      products(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { handle }
      }
    }
  }`;

const Q_SPG_VARIANTS = `#graphql
  query MoreSPGVariants($id: ID!, $cursor: String) {
    sellingPlanGroup(id: $id) {
      productVariants(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { title sku product { handle } }
      }
    }
  }`;

const M_SPG_CREATE = `#graphql
  mutation MoreSPGCreate($input: SellingPlanGroupInput!, $resources: SellingPlanGroupResourceInput) {
    sellingPlanGroupCreate(input: $input, resources: $resources) {
      sellingPlanGroup { id }
      userErrors { field message }
    }
  }`;

const M_SPG_ADD_PRODUCTS = `#graphql
  mutation MoreSPGAddProducts($id: ID!, $productIds: [ID!]!) {
    sellingPlanGroupAddProducts(id: $id, productIds: $productIds) {
      userErrors { field message }
    }
  }`;

const M_SPG_ADD_VARIANTS = `#graphql
  mutation MoreSPGAddVariants($id: ID!, $productVariantIds: [ID!]!) {
    sellingPlanGroupAddProductVariants(id: $id, productVariantIds: $productVariantIds) {
      userErrors { field message }
    }
  }`;

async function pagedNodes(admin, query, root, conn, variables) {
  const out = [];
  let cursor = null;
  do {
    const d = await gql(admin, query, { ...variables, cursor });
    const c = d?.[root]?.[conn];
    out.push(...nodes(c));
    cursor = c?.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null;
  } while (cursor);
  return out;
}

export async function migrateSellingPlans(ctx) {
  const { source, target, onLog, counters } = ctx;
  let list;
  let tList;
  try {
    list = await fetchAll(source, Q_SPG_LIST, "sellingPlanGroups");
    tList = await fetchAll(target, Q_SPG_LIST, "sellingPlanGroups");
  } catch (err) {
    if (permissionStop(ctx, err, "Selling plans")) return;
    throw err;
  }
  const have = new Set(tList.map(groupKey));
  const ack = !!ctx.options?.sellingPlansAck;
  onLog(`Total ${list.length} selling plan group(s) found.`);
  let heldBack = 0;
  let made = 0;

  for (const g of list) {
    if (ctx.stopOnQuota()) {
      onLog("Quota reached — stopping selling plans.");
      break;
    }
    if (!(await ctx.next(g.id, `Selling plan group ${g.name}`))) continue;
    if (have.has(groupKey(g))) {
      counters.skipped++;
      onLog(`↪︎ Exists: ${g.name}`);
      continue;
    }
    let sg;
    try {
      sg = (await gql(source, Q_SPG_DETAIL, { id: g.id }))?.sellingPlanGroup;
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${g.name} — couldn't read it: ${short(err)}`);
      continue;
    }
    if (needsBillingApp(sg) && !ack) {
      counters.skipped++;
      heldBack++;
      onLog(`↪︎ Held back ${g.name} — it charges customers after checkout (renewals or a remaining balance). Tick "I understand" on the Migrate page to copy it anyway.`);
      continue;
    }
    if (!ctx.canCreate()) {
      ctx.notCreated(`selling plan group ${g.name}`);
      continue;
    }
    try {
      const productIds = [];
      const productHandles = new Set();
      let missing = 0;
      for (const p of await pagedNodes(source, Q_SPG_PRODUCTS, "sellingPlanGroup", "products", { id: g.id })) {
        productHandles.add(p.handle);
        const tp = await targetProduct(ctx, p.handle);
        if (tp?.id) productIds.push(tp.id);
        else missing++;
      }
      const variantIds = [];
      for (const v of await pagedNodes(source, Q_SPG_VARIANTS, "sellingPlanGroup", "productVariants", { id: g.id })) {
        if (productHandles.has(v.product?.handle)) continue; // the whole product is in already
        const id = await targetVariantId(ctx, v);
        if (id) variantIds.push(id);
        else missing++;
      }
      const resources = { productIds: productIds.slice(0, 250), productVariantIds: variantIds.slice(0, 250) };
      const { data, errs } = await mutate(ctx, M_SPG_CREATE, { input: sellingPlanGroupInput(sg), resources }, "sellingPlanGroupCreate");
      if (errs.length) {
        counters.failed++;
        onLog(`✕ ${g.name} — ${errText(errs)}`);
        continue;
      }
      const id = data?.sellingPlanGroup?.id;
      counters.created++;
      made++;
      ctx.consume(id);
      have.add(groupKey(g));
      // the rest, 250 per call; a refused or failed batch is logged and the
      // ✓ line counts only what was attached
      const addRest = async (ids, mutation, arg, root, what) => {
        let left = 0;
        for (let i = 250; i < ids.length; i += 250) {
          const batch = ids.slice(i, i + 250);
          try {
            const { errs: bErrs } = await mutate(ctx, mutation, { id, [arg]: batch }, root);
            if (bErrs.length) {
              left += batch.length;
              onLog(`  ⚠ ${g.name}: ${batch.length} ${what} not attached — ${errText(bErrs)}`);
            }
          } catch (err) {
            left += batch.length;
            onLog(`  ⚠ ${g.name}: ${batch.length} ${what} not attached — ${short(err)}`);
          }
        }
        return left;
      };
      const productsLeft = await addRest(productIds, M_SPG_ADD_PRODUCTS, "productIds", "sellingPlanGroupAddProducts", "product(s)");
      const variantsLeft = await addRest(variantIds, M_SPG_ADD_VARIANTS, "productVariantIds", "sellingPlanGroupAddProductVariants", "variant(s)");
      const pAttached = productIds.length - productsLeft;
      const vAttached = variantIds.length - variantsLeft;
      onLog(`✓ ${g.name}: ${nodes(sg.sellingPlans).length} plan(s), ${pAttached} product(s)${vAttached ? `, ${vAttached} variant(s)` : ""}`);
      if (productsLeft || variantsLeft) {
        onLog(`  ⚠ ${g.name}: ${productsLeft + variantsLeft} product(s)/variant(s) not attached — add them to this plan in Shopify admin`);
      }
      if (missing) onLog(`  ⚠ ${missing} product(s)/variant(s) aren't on this store — copy Products first`);
    } catch (err) {
      counters.failed++;
      onLog(`✕ ${g.name} — ${short(err)}`);
    }
    await sleep(250);
  }
  if (made) {
    onLog("⚠ Copied plans belong to ZS Store Sync & Backup on this store. ZS Store Sync & Backup doesn't charge renewals: install your subscription / pre-order app here and set its plans up with that app before selling them. Existing subscription contracts are never copied.");
  }
  if (heldBack) onLog(`  ${heldBack} group(s) held back for that reason.`);
}
