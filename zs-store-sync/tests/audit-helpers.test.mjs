// Audit fixes (helpers): compare-at clearing, market shipping currency,
// province-split zones, read limits on market shipping options.
import { test } from "node:test";
import assert from "node:assert/strict";
import { priceFieldsFor } from "../app/lib/price-rules.js";
import {
  pickCurrency,
  optionCreateInput,
  zoneMethodsToOptions,
  marketForZone,
  splitCountryCodes,
  zoneMarketSkipReason,
  truncationNotes,
  marketToZoneInput,
} from "../app/lib/market-shipping-core.js";

const money = (amount, currencyCode) => ({ amount: String(amount), currencyCode });
const region = (...codes) => ({
  conditions: { regionsCondition: { regions: { nodes: codes.map((code) => ({ __typename: "MarketRegionCountry", code })) } } },
});

test("a compare-at removed on the source is cleared on sync (null, not dropped)", () => {
  const f = priceFieldsFor({ price: "9.00", compareAtPrice: null }, null, { existing: true }).fields;
  assert.equal(f.compareAtPrice, null);
  assert.ok("compareAtPrice" in JSON.parse(JSON.stringify(f)));
  assert.equal(priceFieldsFor({ price: "9.00", compareAtPrice: "12.00" }, null, { existing: true }).fields.compareAtPrice, "12.00");
});

test("pickCurrency: only the source store's currency moves to this store's", () => {
  const stores = { sourceCurrency: "USD", targetCurrency: "GBP" };
  assert.equal(pickCurrency("USD", stores), "GBP");
  assert.equal(pickCurrency("EUR", stores), "EUR");
  assert.equal(pickCurrency(undefined, stores), "GBP");
  assert.equal(pickCurrency("EUR", { sourceCurrency: "USD", targetCurrency: "USD" }), "EUR");
  assert.equal(pickCurrency("EUR", { sourceCurrency: "USD" }), "EUR");
});

test("a market option in its own currency keeps it (4.90 EUR never becomes 4.90 USD)", () => {
  const eur = {
    __typename: "DeliveryFlatRateOptionDefinition",
    name: "Standard EU",
    currency: "EUR",
    rateGroups: { nodes: [{ rate: { price: money("4.90", "EUR") } }] },
  };
  const built = optionCreateInput(eur, { currency: "USD", sourceCurrency: "USD" });
  assert.equal(built.input.flatRate.currency, "EUR");
  assert.deepEqual(built.input.flatRate.rateGroups[0].rate.price, money("4.90", "EUR"));

  const home = { ...eur, name: "Standard", currency: "GBP", rateGroups: { nodes: [{ rate: { price: money("5", "GBP") } }] } };
  const moved = optionCreateInput(home, { currency: "USD", sourceCurrency: "GBP" });
  assert.equal(moved.input.flatRate.currency, "USD");
  assert.equal(moved.input.flatRate.rateGroups[0].rate.price.currencyCode, "USD");
});

test("legacy zone rates: source-currency amounts retarget, others keep their currency", () => {
  const m = (name, amount, cur) => ({
    name,
    active: true,
    rateProvider: { __typename: "DeliveryRateDefinition", price: money(amount, cur) },
    methodConditions: [],
  });
  const { options } = zoneMethodsToOptions([m("Std", 5, "GBP"), m("EU", 4.9, "EUR")], { currency: "USD", sourceCurrency: "GBP" });
  assert.equal(options[0].flatRate.currency, "USD");
  assert.equal(options[0].flatRate.rateGroups[0].rate.price.currencyCode, "USD");
  assert.equal(options[1].flatRate.currency, "EUR");
  assert.equal(options[1].flatRate.rateGroups[0].rate.price.currencyCode, "EUR");
});

test("province-split zones are not widened to a whole-country market", () => {
  const zone = (name, code, provinces) => ({
    name,
    countries: [{ code: { countryCode: code }, provinces: provinces.map((p) => ({ code: p })) }],
  });
  const west = zone("US West", "US", ["CA", "OR", "WA"]);
  const east = zone("US East", "US", ["NY", "NJ"]);
  const canada = zone("Canada", "CA", ["ON", "QC", "BC"]); // whole country, provinces listed
  const split = splitCountryCodes([west, east, canada]);
  assert.deepEqual([...split], ["US"]);
  const markets = [{ id: "m-us", ...region("US") }, { id: "m-ca", ...region("CA") }];
  assert.equal(marketForZone(west, markets, { splitCountries: split }), null);
  assert.match(zoneMarketSkipReason(west, { splitCountries: split }), /some provinces\/states of US/);
  assert.equal(zoneMarketSkipReason(canada, { splitCountries: split }), null);
  assert.equal(marketForZone(canada, markets, { splitCountries: split }).id, "m-ca");
  // a single whole-country zone still maps
  const us = zone("US", "US", ["CA", "NY"]);
  assert.equal(marketForZone(us, markets, { splitCountries: splitCountryCodes([us]) }).id, "m-us");
});

test("rate groups / tiers past the read limit are reported, not dropped silently", () => {
  const opt = {
    __typename: "DeliveryValueBasedOptionDefinition",
    name: "By value",
    currency: "USD",
    rateGroups: {
      pageInfo: { hasNextPage: true },
      nodes: [
        {
          conditions: { collections: { pageInfo: { hasNextPage: false }, nodes: [] } },
          rates: { pageInfo: { hasNextPage: true }, nodes: [{ minValue: money(0, "USD"), price: money(5, "USD") }] },
        },
      ],
    },
  };
  const notes = truncationNotes(opt);
  assert.equal(notes.length, 2);
  const built = optionCreateInput(opt, { currency: "USD", sourceCurrency: "USD" });
  assert.ok(built.input);
  assert.equal(built.skipped.length, 2);
  const zone = marketToZoneInput({ name: "US", ...region("US") }, [opt], { currency: "USD" });
  assert.equal(zone.skipped.length, 2);
  assert.deepEqual(truncationNotes({ rateGroups: { nodes: [] } }), []);
});
