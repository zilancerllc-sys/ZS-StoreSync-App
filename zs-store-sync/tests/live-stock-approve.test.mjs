// "These changes are right, copy them" on the Price & stock rules page, and the
// engine's English status lines in the merchant's language.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";
import { tStatus, STATUS_LINES } from "../app/lib/status-text.js";
import { pickTargetVariant, planInventoryWrites, tooManyZeros } from "../app/lib/inventory-guards.js";

const route = await load("routes/app.rules.jsx");
const { countingDone } = await load("live-inventory.server.js");
const OWN = "own.myshopify.com";
const SRC = "src.myshopify.com";

function setup({ plan = "growth", live = {}, waiting = 25, verified = true } = {}) {
  stub.db = memoryDb({
    liveInventorySync: { rows: [{ id: "L1", ownerShop: OWN, sourceShop: SRC, enabled: true, pausedAt: new Date(), pauseReason: "25 variants would drop to 0 at once (your limit is 20)", approvedAt: null, approvedZeros: null, queuedZeros: 18, zerosCountedAt: new Date(), locationMapJson: "{}", maxZeroPerBatch: 20, maxUnitChange: 1000, lastSummary: null, activityJson: "[]", ...live }] },
    pendingInventorySync: { rows: Array.from({ length: waiting }, (_, i) => ({ id: `p${i}`, ownerShop: OWN, sourceShop: SRC, inventoryItemId: String(i), createdAt: new Date(Date.now() - 1000) })) },
    session: { rows: [{ id: "t", shop: SRC, isOnline: false, accessToken: "x" }] },
    storeConnection: { rows: [{ id: "c", ownerShop: OWN, sourceShop: SRC, codeVerified: true, authorized: verified }].filter(() => verified) },
    subscription: { rows: [{ id: "s", shop: OWN, plan, periodStart: new Date(), usageJson: "{}", status: "active" }] },
  });
  const admin = { graphql: async () => ({ json: async () => ({ data: { locations: { edges: [], pageInfo: { hasNextPage: false } } } }) }) };
  stub.admin = async () => ({ admin });
  stub.authAdmin = async () => ({ session: { shop: OWN }, admin });
}
const post = (fields) =>
  route.action({ request: new Request("http://app.test/app/rules", { method: "POST", body: new URLSearchParams(fields) }) });
const row = () => stub.db.tables.liveInventorySync[0];

test("approveLive: lets what is waiting through once and keeps the limits", async () => {
  setup();
  assert.deepEqual(await post({ intent: "approveLive", sourceShop: SRC, zeros: "18" }), { ok: true, intent: "approveLive", approved: true, queued: 25 });
  assert.equal(row().pausedAt, null);
  assert.ok(row().approvedAt instanceof Date);
  assert.equal(row().maxZeroPerBatch, 20);
  assert.equal(row().approvedZeros, 18, "the confirmed number is the limit of this approval");
});

test("approveLive: nothing is approved without the number that was shown", async () => {
  for (const zeros of [undefined, "", "null", "-1"]) {
    setup();
    const r = await post({ intent: "approveLive", sourceShop: SRC, ...(zeros === undefined ? {} : { zeros }) });
    assert.deepEqual(r, { ok: false, intent: "approveLive", error: "The waiting changes are still being counted. Reload this page and try again." });
    assert.ok(row().pausedAt, "still paused");
    assert.equal(row().approvedAt, null);
  }
});

test("approveLive: refused when not paused, without the plan, and for an unknown store", async () => {
  setup({ live: { pausedAt: null } });
  assert.deepEqual(await post({ intent: "approveLive", sourceShop: SRC, zeros: "18" }), { ok: false, intent: "approveLive", error: "Live stock sync isn't paused." });
  setup({ plan: "starter" });
  const r = await post({ intent: "approveLive", sourceShop: SRC, zeros: "18" });
  assert.equal(r.ok, false);
  assert.ok(row().pausedAt, "still paused");
  setup({ verified: false });
  assert.equal((await post({ intent: "approveLive", sourceShop: SRC, zeros: "18" })).ok, false);
  assert.ok(row().pausedAt, "still paused");
});

test("the page gets both numbers, and knows while they are still counted", async () => {
  const page = async () => {
    const { waiting, zeros, counting } = (await route.loader({ request: new Request("http://app.test/app/rules") })).live;
    return { waiting, zeros, counting };
  };
  setup({ waiting: 25 });
  assert.deepEqual(await page(), { waiting: 25, zeros: 18, counting: false });
  setup({ waiting: 3, live: { pausedAt: null } });
  assert.deepEqual(await page(), { waiting: 0, zeros: null, counting: false });
  setup({ waiting: 0, live: { id: "L2", queuedZeros: null, zerosCountedAt: null } });
  assert.deepEqual(await page(), { waiting: 0, zeros: null, counting: true });
  await countingDone();
  assert.deepEqual(await page(), { waiting: 0, zeros: 0, counting: false });
});

test("the confirm names both numbers and sends the confirmed zeros", () => {
  const src = fs.readFileSync(new URL("../app/routes/app.rules.jsx", import.meta.url), "utf8");
  assert.match(src, /intent: "approveLive", sourceShop: source, zeros: String\(shown\.zeros\)/);
  assert.match(src, /\{ n: shown\.waiting \}/);
  assert.match(src, /You approve up to \{n\} variants going to 0[^"]*", \{ n: shown\.zeros \}/);
  assert.match(src, /\|\| live\.zeros == null\}/, "no button before the number is known");
});

const dict = (l) => JSON.parse(fs.readFileSync(new URL(`../app/i18n/${l}.json`, import.meta.url), "utf8"));
const LANGS = ["de", "fr", "es", "it", "ja", "pt-BR"];
// strict: a text that isn't in the dictionary fails the test
const strict = (d) => (key, vars = {}) => {
  assert.ok(key in d, `not translated: ${key}`);
  return d[key].replace(/\{(\w+)\}/g, (_, k) => vars[k]);
};

test("the engine's summary and activity lines are translated, also a reason inside a line", () => {
  const fix = "give each variant its own SKU, or the product the same handle and options on both stores";
  const two = [{ sku: "A. 1" }, { sku: "A. 1" }];
  const ambiguous = pickTargetVariant({ sku: "A. 1", candidatesBySku: two }).skip;
  const lines = [
    "Can't reach the source store since 2027-01-02 09:15 UTC. Stock changes are kept and copied once it answers.",
    "Gave up after 30 tries: the source store didn't answer",
    "Gave up after 5 tries: couldn't read this store (its stock wasn't returned)",
    "12 change(s) not written",
    tooManyZeros(40, 7),
    "SKU A, SKU B, SKU C, SKU D, barcode 5 and 3 more",
    `on more than one variant each, so their stock isn't copied: ${fix}`,
    ambiguous,
    `${ambiguous}. Its stock isn't copied: ${fix}`,
    pickTargetVariant({ sku: "A", candidatesBySku: [{ sku: "A" }], sourceSkuCount: 2 }).skip,
    pickTargetVariant({}).skip,
    pickTargetVariant({ sku: "A" }).skip,
    ...planInventoryWrites([
      { label: "a" }, { label: "b", sourceLevels: [], target: null },
      { label: "c", sourceLevels: [{ locationId: "1", available: null }], target: { inventoryItemId: "i" } },
      { label: "d", sourceLevels: [], target: { inventoryItemId: "i" } },
    ], { 1: "2" }).skipped.map((s) => s.reason),
    ...STATUS_LINES,
  ];
  for (const l of LANGS) for (const line of lines) assert.doesNotMatch(tStatus(strict(dict(l)), line), /\{\w+\}|undefined/, `${l}: ${line}`);
  const de = tStatus(strict(dict("de")), `${ambiguous}. Its stock isn't copied: ${fix}`);
  assert.match(de, /^SKU A\. 1 gehört zu 2 Varianten in diesem Shop\. Der Bestand/);
});

test("what Shopify answers stays as it came", () => {
  const t = (k, v) => k.replace(/\{(\w+)\}/g, (_, x) => v[x]);
  assert.equal(tStatus(t, "The quantity can't be negative."), "The quantity can't be negative.");
  assert.equal(tStatus(t, "Gave up after 5 tries: Access denied"), "Gave up after 5 tries: Access denied");
});

test("every fixed reason in the live stock code is a known line", () => {
  for (const f of ["live-inventory.server.js", "lib/inventory-guards.js"]) {
    const src = fs.readFileSync(new URL(`../app/${f}`, import.meta.url), "utf8");
    for (const m of src.matchAll(/(?:\bskip\s*[:=]|\breason:|NO_ANSWER =|TOO_MANY =|stop \|\||new Error\()\s*"([^"]+)"/g)) {
      assert.ok(STATUS_LINES.includes(m[1]) || m[1] === "correction", `${f}: ${m[1]}`);
    }
  }
});

test("More apps: category, description and badge are translated", async () => {
  const { RECOMMENDED_APPS } = await load("recommended-apps.js");
  const src = fs.readFileSync(new URL("../app/routes/app._index.jsx", import.meta.url), "utf8");
  for (const k of ["category", "description", "badge"]) {
    assert.ok(src.includes(`{t(app.${k})}`), k);
    for (const a of RECOMMENDED_APPS) for (const l of LANGS) assert.ok(dict(l)[a[k]], `${l}: ${a[k]}`);
  }
});

test("plan cards leave out a data type the plan doesn't have", () => {
  const src = fs.readFileSync(new URL("../app/routes/app.plan.jsx", import.meta.url), "utf8");
  for (const k of ["markets", "sellingPlans", "b2b"]) assert.match(src, new RegExp(`L\\.${k} > 0 && \\{ text:`));
});
