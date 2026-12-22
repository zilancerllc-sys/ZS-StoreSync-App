// Pure helpers for copying shipping on stores that use market-driven shipping.
// No API calls here, so every mapping can be unit tested.
//
// Under market-driven shipping (Admin API 2026-07+, ShopFeatures.marketDrivenShipping)
// a merchant's shipping options live on each market (Market.delivery.shipping)
// instead of in merchant-owned delivery profiles; Shopify ignores the zones and
// rates of merchant profiles on those stores at checkout, so they must not be
// read from or written to there.
// https://shopify.dev/docs/apps/build/orders-fulfillment/market-driven-shipping/upgrade-your-app
//
// Source option shape (Admin API 2026-10, DeliveryOptionDefinition):
//   { __typename, id, name?, description, isActive, currency,
//     freeDeliveryMinimumValue { amount currencyCode },
//     rateGroups { nodes: [ group ] } }
//   group (flat):    { conditions, rate { price, transitTimeMinSeconds, transitTimeMaxSeconds } }
//   group (value):   { conditions, rates { nodes: [{ minValue, maxValue, price, transit… }] } }
//   group (weight):  { conditions, rates { nodes: [{ minWeight, maxWeight, price, transit… }] } }
//   group (carrier): { conditions, carrierService { name formattedName }, absoluteAdjustment,
//                      percentageAdjustment, autoIncludeNewServices, serviceConfiguration [{ name status }] }
//   conditions:      { collections { nodes [{ handle }] }, originLocations { nodes [{ name }] } }

import { countriesInput, carrierKey } from "./shipping-core.js";

const lc = (s) => String(s || "").trim().toLowerCase();
const nodes = (conn) => conn?.nodes || [];

export const OPTION_KINDS = {
  DeliveryFlatRateOptionDefinition: "flatRate",
  DeliveryValueBasedOptionDefinition: "valueBased",
  DeliveryWeightBasedOptionDefinition: "weightBased",
  DeliveryCarrierCalculatedOptionDefinition: "carrierCalculated",
};

// Every gid type a market shipping option can come back as (used by Undo).
export const OPTION_GID_TYPES = [...Object.keys(OPTION_KINDS), "DeliveryOptionDefinition"];

const money = (m, currency) =>
  m && m.amount != null ? { amount: String(m.amount), currencyCode: currency || m.currencyCode } : null;

const weight = (w) => (w && w.value != null ? { unit: w.unit, value: Number(w.value) } : null);

function transit(r) {
  const out = {};
  if (r?.transitTimeMinSeconds != null) out.transitTimeMinSeconds = r.transitTimeMinSeconds;
  if (r?.transitTimeMaxSeconds != null) out.transitTimeMaxSeconds = r.transitTimeMaxSeconds;
  return out;
}

// A shipping option's name for re-runs and log lines. Carrier-calculated
// options have no name of their own, so the carrier stands in for it.
export function optionName(opt) {
  if (opt?.name) return opt.name;
  const g = nodes(opt?.rateGroups)[0];
  const cs = g?.carrierService;
  return cs?.formattedName || cs?.name || "Carrier-calculated rates";
}

// Re-run key. Carrier-calculated options are told apart by their carrier.
export function optionKey(opt) {
  const kind = OPTION_KINDS[opt?.__typename] || "?";
  if (kind === "carrierCalculated") return `${kind}:${nodes(opt?.rateGroups)[0]?.carrierService?.id || ""}`;
  return `${kind}:${lc(optionName(opt))}`;
}

// Rate group conditions → DeliveryRateConditionsCreateInput. A condition that
// points at a collection or location this store doesn't have can't be copied:
// dropping it would widen the rate to every product / location, so the whole
// rate group is skipped instead.
export function rateConditionsInput(conditions, { collections = new Map(), locations = new Map() } = {}) {
  const out = {};
  const missing = [];
  const cols = nodes(conditions?.collections);
  if (cols.length) {
    const ids = [];
    for (const c of cols) {
      const id = collections.get(lc(c.handle));
      if (id) ids.push(id);
      else missing.push(`collection "${c.handle}"`);
    }
    if (ids.length) out.collectionsToAdd = ids;
  }
  const locs = nodes(conditions?.originLocations);
  if (locs.length) {
    const ids = [];
    for (const l of locs) {
      const id = locations.get(lc(l.name));
      if (id) {
        if (!ids.includes(id)) ids.push(id);
      } else missing.push(`location "${l.name}"`);
    }
    if (ids.length) out.originLocationsToAdd = ids;
  }
  return { input: out, missing };
}

// Which currency an amount is written in on this store. Only amounts in the
// source store's own currency move to this store's currency (as the same
// numbers — the run log says so); an amount in a market's local currency
// (4.90 EUR on a store that sells in USD) keeps its currency, so it is never
// turned into 4.90 USD.
//   own:            the amount's / option's currency on the source
//   sourceCurrency: the source store's currency
//   targetCurrency: this store's currency
export function pickCurrency(own, { sourceCurrency, targetCurrency } = {}) {
  if (!targetCurrency) return own || undefined;
  if (own && sourceCurrency && own !== sourceCurrency) return own;
  return targetCurrency;
}

// One market shipping option → DeliveryOptionDefinitionCreateInput, or
// { skip: reason }. `currency` is this store's currency; with `sourceCurrency`
// it is used only for options priced in the source store's currency
// (pickCurrency). Without `sourceCurrency` it applies to every option.
export function optionCreateInput(opt, { collections, locations, carriers = new Map(), currency: targetCurrency, sourceCurrency } = {}) {
  const kind = OPTION_KINDS[opt?.__typename];
  if (!kind) return { skip: "unknown shipping option type" };
  const currency = sourceCurrency ? pickCurrency(opt.currency, { sourceCurrency, targetCurrency }) : targetCurrency;
  const cur = currency || opt.currency;
  const base = { currency: cur };
  if (kind !== "carrierCalculated") {
    if (!opt.name) return { skip: "no name" };
    base.name = opt.name;
  }
  if (opt.description) base.description = opt.description;
  if (opt.isActive != null) base.isActive = !!opt.isActive;
  const free = money(opt.freeDeliveryMinimumValue, currency);
  if (free) base.freeDeliveryMinimumValue = free;

  const skipped = truncationNotes(opt);
  const rateGroups = [];
  for (const g of nodes(opt.rateGroups)) {
    const cond = rateConditionsInput(g.conditions, { collections, locations });
    if (cond.missing.length) {
      skipped.push(`a rate for ${cond.missing.join(", ")} (not on this store)`);
      continue;
    }
    const conditions = cond.input;
    if (kind === "flatRate") {
      const price = money(g.rate?.price, currency);
      if (!price) continue;
      const group = { rate: { price, ...transit(g.rate) } };
      if (Object.keys(conditions).length) group.conditions = conditions;
      rateGroups.push(group);
    } else if (kind === "valueBased") {
      const rates = [];
      for (const r of nodes(g.rates)) {
        const price = money(r.price, currency);
        const minValue = money(r.minValue, currency);
        if (!price || !minValue) continue;
        const rate = { minValue, price, ...transit(r) };
        const max = money(r.maxValue, currency);
        if (max) rate.maxValue = max;
        rates.push(rate);
      }
      if (rates.length) rateGroups.push({ conditions, rates });
    } else if (kind === "weightBased") {
      const rates = [];
      for (const r of nodes(g.rates)) {
        const price = money(r.price, currency);
        const minWeight = weight(r.minWeight);
        if (!price || !minWeight) continue;
        const rate = { minWeight, price, ...transit(r) };
        const max = weight(r.maxWeight);
        if (max) rate.maxWeight = max;
        rates.push(rate);
      }
      if (rates.length) rateGroups.push({ conditions, rates });
    } else {
      const id = carriers.get(carrierKey(g.carrierService));
      if (!id) {
        skipped.push(`carrier "${g.carrierService?.formattedName || g.carrierService?.name || "?"}" isn't on this store`);
        continue;
      }
      const group = { carrierServiceId: id, autoIncludeNewServices: !!g.autoIncludeNewServices };
      const adj = money(g.absoluteAdjustment, currency);
      if (adj) group.absoluteAdjustment = adj;
      if (g.percentageAdjustment != null) group.percentageAdjustment = g.percentageAdjustment;
      const services = (g.serviceConfiguration || []).filter((s) => s?.name && s?.status);
      if (services.length) group.serviceConfiguration = services.map((s) => ({ name: s.name, status: s.status }));
      if (Object.keys(conditions).length) group.conditions = conditions;
      rateGroups.push(group);
    }
  }
  // weight-based and carrier-calculated options hold exactly one rate group
  if (kind === "weightBased" || kind === "carrierCalculated") rateGroups.splice(1);
  if (!rateGroups.length) return { skip: skipped.length ? skipped.join("; ") : "no rates", skipped };
  return { input: { [kind]: { ...base, rateGroups } }, skipped };
}

// What the source read of one option left out. Rate groups, rates and rate
// conditions are read only up to a limit, so anything past it is listed here
// instead of being dropped silently (needs pageInfo { hasNextPage } on those
// connections in the query).
export function truncationNotes(opt) {
  const out = [];
  if (opt?.rateGroups?.pageInfo?.hasNextPage) out.push("rate groups past the first ones read");
  for (const g of nodes(opt?.rateGroups)) {
    if (g?.rates?.pageInfo?.hasNextPage) out.push("rate tiers past the first ones read");
    if (g?.conditions?.collections?.pageInfo?.hasNextPage) out.push("some collections a rate is limited to (past the first ones read; the rate is copied for the others)");
    if (g?.conditions?.originLocations?.pageInfo?.hasNextPage) out.push("some locations a rate is limited to (past the first ones read; the rate is copied for the others)");
  }
  return [...new Set(out)];
}

// Which target market a source market's shipping belongs to: same handle or
// name, and the stores' home (primary) markets map to each other.
export function findTargetMarket(m, targetMarkets) {
  const list = targetMarkets || [];
  const byKey = list.find((t) => (m?.handle && lc(t.handle) === lc(m.handle)) || lc(t.name) === lc(m?.name));
  if (byKey) return byKey;
  if (m?.primary) return list.find((t) => t.primary) || null;
  return null;
}

export function marketCountryCodes(m) {
  return nodes(m?.conditions?.regionsCondition?.regions)
    .filter((r) => r.__typename === "MarketRegionCountry" && r.code)
    .map((r) => r.code);
}

// ─── legacy profile zone → market shipping (source legacy, this store market-driven)

// Countries a legacy zone covers (rest-of-world zones have no fixed list).
export function zoneCountryCodes(zone) {
  if ((zone?.countries || []).some((c) => c?.code?.restOfWorld)) return null;
  return (zone?.countries || []).map((c) => c?.code?.countryCode).filter(Boolean);
}

// Countries that more than one of these zones covers: such a country is split
// by provinces / states between the zones (US West: CA, OR, WA; US East: …).
export function splitCountryCodes(zones) {
  const seen = new Map();
  for (const z of zones || []) {
    for (const code of new Set(zoneCountryCodes(z) || [])) seen.set(code, (seen.get(code) || 0) + 1);
  }
  return new Set([...seen].filter(([, n]) => n > 1).map(([code]) => code));
}

// Why a zone can't go onto a market, or null. A market covers whole
// countries, so a zone with only some provinces of a country (one that is
// split between zones) would be widened to the whole country there.
export function zoneMarketSkipReason(zone, { splitCountries = new Set() } = {}) {
  const partial = (zone?.countries || [])
    .filter((c) => c?.code?.countryCode && (c.provinces || []).length && splitCountries.has(c.code.countryCode))
    .map((c) => c.code.countryCode);
  if (!partial.length) return null;
  return `it covers only some provinces/states of ${[...new Set(partial)].join(", ")} and a market covers whole countries — add these rates in Settings › Markets`;
}

// The target market whose countries are exactly the zone's countries.
// `splitCountries` (splitCountryCodes of the profile's zones): a zone limited
// to some provinces of such a country gets no market (zoneMarketSkipReason).
export function marketForZone(zone, targetMarkets, { splitCountries } = {}) {
  if (splitCountries && zoneMarketSkipReason(zone, { splitCountries })) return null;
  const codes = zoneCountryCodes(zone);
  if (!codes?.length) return null;
  const want = [...new Set(codes)].sort().join(",");
  return (targetMarkets || []).find((m) => [...new Set(marketCountryCodes(m))].sort().join(",") === want) || null;
}

function bounds(conditions, field) {
  let min = null;
  let max = null;
  for (const c of conditions || []) {
    if (c.field !== field) continue;
    const crit = c.conditionCriteria || {};
    if (/GREATER/.test(c.operator)) min = crit;
    else if (/LESS/.test(c.operator)) max = crit;
  }
  return { min, max };
}

// Legacy zone method definitions → market shipping options. Methods with the
// same name and kind become one option with several tiers, as the market
// model groups them.
// `currency` is this store's currency; with `sourceCurrency`, only amounts in
// the source store's currency are moved to it (pickCurrency).
export function zoneMethodsToOptions(methods, { carriers = new Map(), currency: targetCurrency, sourceCurrency } = {}) {
  const options = new Map();
  const skipped = [];
  for (const m of methods || []) {
    const rp = m?.rateProvider || {};
    const own = rp.price?.currencyCode || rp.fixedFee?.currencyCode;
    const currency = sourceCurrency ? pickCurrency(own, { sourceCurrency, targetCurrency }) : targetCurrency;
    const has = (f) => (m.methodConditions || []).some((c) => c.field === f);
    if (rp.__typename === "DeliveryParticipant") {
      const id = carriers.get(carrierKey(rp.carrierService));
      if (!id) {
        skipped.push(`${m.name || "?"}: carrier "${rp.carrierService?.formattedName || rp.carrierService?.name || "?"}" isn't on this store`);
        continue;
      }
      const group = {
        carrierServiceId: id,
        autoIncludeNewServices: !!rp.adaptToNewServicesFlag,
        serviceConfiguration: (rp.participantServices || []).map((s) => ({ name: s.name, status: s.active ? "INCLUDED" : "EXCLUDED" })),
      };
      const fee = money(rp.fixedFee, currency);
      if (fee) group.absoluteAdjustment = fee;
      if (rp.percentageOfRateFee) group.percentageAdjustment = Math.round(Number(rp.percentageOfRateFee));
      if (!group.serviceConfiguration.length) delete group.serviceConfiguration;
      options.set(`c:${id}`, { carrierCalculated: { currency: currency || fee?.currencyCode, isActive: m.active !== false, rateGroups: [group] } });
      continue;
    }
    if (rp.__typename !== "DeliveryRateDefinition" || !rp.price) {
      skipped.push(`${m?.name || "?"}: unknown rate type`);
      continue;
    }
    const price = money(rp.price, currency);
    const cur = currency || rp.price.currencyCode;
    if (has("TOTAL_WEIGHT")) {
      const { min, max } = bounds(m.methodConditions, "TOTAL_WEIGHT");
      const key = `w:${lc(m.name)}`;
      const opt = options.get(key) || { weightBased: { name: m.name, currency: cur, isActive: m.active !== false, rateGroups: [{ conditions: {}, rates: [] }] } };
      const rate = { minWeight: weight(min) || { unit: max?.unit || "KILOGRAMS", value: 0 }, price };
      if (max) rate.maxWeight = weight(max);
      opt.weightBased.rateGroups[0].rates.push(rate);
      options.set(key, opt);
    } else if (has("TOTAL_PRICE")) {
      const { min, max } = bounds(m.methodConditions, "TOTAL_PRICE");
      const key = `v:${lc(m.name)}`;
      const opt = options.get(key) || { valueBased: { name: m.name, currency: cur, isActive: m.active !== false, rateGroups: [{ conditions: {}, rates: [] }] } };
      const rate = { minValue: money(min, currency) || { amount: "0", currencyCode: cur }, price };
      if (max) rate.maxValue = money(max, currency);
      opt.valueBased.rateGroups[0].rates.push(rate);
      options.set(key, opt);
    } else {
      const key = `f:${lc(m.name)}`;
      if (options.has(key)) continue;
      const opt = { flatRate: { name: m.name, currency: cur, isActive: m.active !== false, rateGroups: [{ rate: { price } }] } };
      if (m.description) opt.flatRate.description = m.description;
      options.set(key, opt);
    }
  }
  return { options: [...options.values()], skipped };
}

// Key of a create input, comparable with optionKey() of an existing option.
export function inputKey(input) {
  const kind = Object.keys(input || {})[0];
  const v = input?.[kind] || {};
  if (kind === "carrierCalculated") return `${kind}:${v.rateGroups?.[0]?.carrierServiceId || ""}`;
  return `${kind}:${lc(v.name || "")}`;
}

// ─── market shipping → legacy zone (source market-driven, this store legacy)

const GTE = "GREATER_THAN_OR_EQUAL_TO";
const LTE = "LESS_THAN_OR_EQUAL_TO";

// A market's shipping options → one DeliveryLocationGroupZoneInput named after
// the market. Rate groups limited to collections or locations have no place in
// a profile zone, so they are listed as not copied.
export function marketToZoneInput(market, options, { carriers = new Map(), currency } = {}) {
  const codes = marketCountryCodes(market);
  const skipped = [];
  if (!codes.length) return { skip: "the market has no countries", skipped };
  const methodDefinitionsToCreate = [];
  for (const opt of options || []) {
    const kind = OPTION_KINDS[opt?.__typename];
    const name = optionName(opt);
    const active = opt.isActive !== false;
    for (const n of truncationNotes(opt)) skipped.push(`${name}: ${n}`);
    for (const g of nodes(opt.rateGroups)) {
      if (nodes(g.conditions?.collections).length || nodes(g.conditions?.originLocations).length) {
        skipped.push(`${name}: a rate limited to some products or locations`);
        continue;
      }
      if (kind === "flatRate") {
        const price = money(g.rate?.price, currency);
        if (price) methodDefinitionsToCreate.push({ name, active, rateDefinition: { price }, ...(opt.description ? { description: opt.description } : {}) });
      } else if (kind === "valueBased" || kind === "weightBased") {
        for (const r of nodes(g.rates)) {
          const price = money(r.price, currency);
          if (!price) continue;
          const md = { name, active, rateDefinition: { price } };
          if (kind === "valueBased") {
            md.priceConditionsToCreate = [{ operator: GTE, criteria: money(r.minValue, currency) }];
            if (r.maxValue) md.priceConditionsToCreate.push({ operator: LTE, criteria: money(r.maxValue, currency) });
          } else {
            md.weightConditionsToCreate = [{ operator: GTE, criteria: weight(r.minWeight) }];
            if (r.maxWeight) md.weightConditionsToCreate.push({ operator: LTE, criteria: weight(r.maxWeight) });
          }
          methodDefinitionsToCreate.push(md);
        }
      } else if (kind === "carrierCalculated") {
        const id = carriers.get(carrierKey(g.carrierService));
        if (!id) {
          skipped.push(`${name}: carrier isn't on this store`);
          continue;
        }
        const participant = {
          carrierServiceId: id,
          adaptToNewServices: !!g.autoIncludeNewServices,
          percentageOfRateFee: Number(g.percentageAdjustment || 0),
          participantServices: (g.serviceConfiguration || []).map((s) => ({ name: s.name, active: s.status === "INCLUDED" })),
        };
        const fee = money(g.absoluteAdjustment, currency);
        if (fee) participant.fixedFee = fee;
        methodDefinitionsToCreate.push({ name, active, participant });
      } else skipped.push(`${name}: unknown shipping option type`);
    }
  }
  const zone = { name: market.name, countries: countriesInput(codes.map((countryCode) => ({ code: { countryCode } }))), methodDefinitionsToCreate };
  return { input: zone, skipped };
}

// Undo id for an option added to a market: "<option gid>?market=<market gid>",
// because an option can only be removed through its market.
export function optionUndoGid(optionId, marketId) {
  return `${optionId}?${new URLSearchParams({ market: marketId }).toString()}`;
}

export function optionUndoVariables(gid) {
  const [option, query = ""] = String(gid).split("?");
  const market = new URLSearchParams(query).get("market") || "";
  return { id: market, input: { delivery: { shipping: { optionDefinitionsToDelete: [option] } } } };
}

// The option a marketUpdate just made, for Undo: an id that wasn't in the
// market's fully read option list before. When more than one id is new (another
// change landed at the same time), only the one whose kind + name matches the
// input counts; when none can be told apart, null.
export function createdOptionId(beforeIds, afterOptions, key) {
  const had = beforeIds instanceof Set ? beforeIds : new Set(beforeIds || []);
  const fresh = (afterOptions || []).filter((o) => o?.id && !had.has(o.id));
  if (!fresh.length) return null;
  const named = fresh.filter((o) => o.__typename && optionKey(o) === key);
  if (named.length === 1) return named[0].id;
  if (fresh.length === 1) return fresh[0].id;
  return null;
}

// Products moved into a custom delivery profile leave the General profile and
// only get the custom profile's rates. So variants may be associated only when
// that profile has rates on this store — or when it had none on the source
// either (then nothing is lost compared with the source).
//   sourceGroups: [{ ids: [target location ids], zones: [...] }] (mapped source groups)
//   targetGroups: optional, the target profile's groups [{ zones: [...] }]
export function canAssociateProfileVariants(sourceGroups, targetGroups = null) {
  const src = sourceGroups || [];
  const sourceHasRates = src.some((g) => (g?.zones || []).length);
  if (!sourceHasRates) return true;
  if (targetGroups) return targetGroups.some((g) => (g?.zones || []).length);
  return src.some((g) => (g?.ids || []).length && (g?.zones || []).length);
}
