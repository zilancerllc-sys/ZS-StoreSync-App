// Round 12: images inside texts, catalogs that couldn't be copied in full, and
// copies that go on by themselves after a restart.
import test from "node:test";
import assert from "node:assert/strict";
import { stub, client, conn, load, product, runEngine, sourceStore, targetStore, variant } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const SRC = "//cdn.shopify.com/s/files/1/0639/6657/6725/files/";
const shop = { TextImagesShop: { shop: { id: "gid://shopify/Shop/63966576725", myshopifyDomain: "src.myshopify.com", primaryDomain: { host: "old.com" } } } };
function links() {
  const m = new Map();
  return { m, load: async (ids) => new Map(ids.filter((i) => m.has(i)).map((i) => [i, m.get(i)])), save: async (l) => l.forEach((x) => m.set(x.sourceId, x.targetId)) };
}
function files({ never = false, refuse = false } = {}) {
  const made = [];
  return {
    made,
    TextImagesCreate: ({ files: f }) => {
      if (refuse) return { fileCreate: { files: [], userErrors: [{ message: "no" }] } };
      return { fileCreate: { files: f.map((x) => { made.push(x.originalSource); return { id: `gid://shopify/MediaImage/${made.length}` }; }), userErrors: [] } };
    },
    TextImagesReady: ({ ids }) => ({ nodes: ids.map((id) => { const n = Number(id.split("/").pop()); return n <= made.length ? { id, fileStatus: never ? "PROCESSING" : "READY", image: never ? null : { url: `https://cdn.shopify.com/s/files/1/0011/files/own-${n}.png?v=5` } } : null; }) }),
  };
}
const item = (i, html) => product({ id: `gid://shopify/Product/${i}`, handle: `p${i}`, title: `P${i}`, descriptionHtml: html, variants: [variant({ id: `v${i}`, sku: `S${i}` })] });
const HTML = `<p>x</p><img src="https:${SRC}a.png?v=1&amp;width=300"><img src='${SRC}a.png?v=1'><img src="//old.com/cdn/shop/files/b.jpg?v=2"><img src="https://other.example/c.png"><img src="https://cdn.shopify.com/s/files/1/0999/files/d.png">`;

test("images inside a description are copied once and the text uses them; other sites' images are left", async () => {
  const f = files();
  const created = [];
  const target = targetStore([], f);
  const mediaLinks = links();
  const opts = { source: sourceStore([item(1, HTML), item(2, HTML)], shop), mode: "migrate", mediaLinks };
  const real = target.graphql;
  target.graphql = (q, o) => { if (/mutation CreateProduct/.test(q)) created.push(o.variables.product.descriptionHtml); return real.call(target, q, o); };
  const r = await runEngine({ ...opts, target });
  assert.deepEqual(f.made.map((u) => u.split("/").pop()), ["a.png", "b.jpg"]);
  // the address keeps its form and what was asked for in it
  const own = "//cdn.shopify.com/s/files/1/0011/files/own-";
  assert.equal(created[1], `<p>x</p><img src="https:${own}1.png?v=1&amp;width=300"><img src='${own}1.png?v=1'><img src="${own}2.png?v=2"><img src="https://other.example/c.png"><img src="https://cdn.shopify.com/s/files/1/0999/files/d.png">`);
  assert.ok(r.logs.some((l) => /^✓ 2 image\(s\) shown inside/.test(l)));
  assert.ok(!r.logs.some((l) => /couldn't be copied and are still/.test(l)));
  // a later run knows them
  await runEngine({ ...opts, source: sourceStore([item(3, HTML)], shop), target });
  assert.equal(f.made.length, 2);
  assert.equal(created.at(-1), created[0]);
});
test("an image Shopify doesn't take or finish keeps its old address, and the run says how many texts", async () => {
  for (const how of [{ never: true }, { refuse: true }]) {
    const sent = [];
    const target = targetStore([], files(how));
    const real = target.graphql;
    target.graphql = (q, o) => { if (/mutation CreateProduct/.test(q)) sent.push(o.variables.product.descriptionHtml); return real.call(target, q, o); };
    const r = await runEngine({ source: sourceStore([item(1, HTML), item(2, "<p>none</p>")], shop), target, mode: "migrate", mediaLinks: links() });
    assert.equal(r.created, 2);
    assert.equal(sent[0], HTML);
    assert.ok(r.logs.some((l) => /^⚠ 1 description.*before you close it/.test(l)), r.logs.join("\n"));
  }
});
test("nothing is uploaded for a product that is skipped, in a preview, or after the plan's limit", async () => {
  const f = files();
  const target = targetStore([], f);
  const base = { source: sourceStore([item(1, HTML)], shop), target, mediaLinks: links() };
  await runEngine({ ...base, mode: "dryrun" });
  await runEngine({ ...base, mode: "sync", limits: { products: 0 } });
  assert.equal(f.made.length, 0);
  await runEngine({ ...base, mode: "migrate" });
  f.made.length = 0;
  await runEngine({ ...base, mode: "migrate", mediaLinks: links() });
  assert.equal(f.made.length, 0);
});

// ── catalogs ────────────────────────────────────────────────────────────────
const catalog = (o) => ({ id: "gid://shopify/MarketCatalog/1", title: "EU", status: "ACTIVE", priceList: { id: "pl", name: "EU", currency: "EUR", parent: { adjustment: { type: "PERCENTAGE_INCREASE", value: 10 } } }, publication: { id: "pub", autoPublish: false }, ...o });
async function copyCatalog(cat, over = {}) {
  const made = [];
  const M = { id: "gid://shopify/Market/1", name: "EU", handle: "eu", primary: false, status: "ACTIVE", type: "REGION" };
  const source = client({
    MoreMarkets: { markets: conn([M]) }, MoreMarket: { market: { ...M, catalogs: conn([cat]), webPresences: conn([]), metafields: conn([]) } },
    MorePrices: { priceList: { prices: conn([{ price: { amount: "5", currencyCode: "EUR" }, compareAtPrice: null, variant: { title: "D", sku: "S", product: { handle: "p" } } }]) } },
    MorePubProducts: { publication: { products: conn([{ handle: "p" }]) } },
  });
  const ok = (k, v) => ({ [k]: { ...v, userErrors: [] } });
  const target = client({
    MoreMarkets: { markets: conn([M]) }, MoreWebPresences: { webPresences: conn([]) }, MoreLocales: { shopLocales: [] }, MoreMarketCatalogTitles: { market: { catalogs: conn([]) } },
    MoreTV: { productByHandle: { id: "gid://shopify/Product/1", variants: conn([{ id: "V", title: "D", sku: "S" }]) } },
    MorePriceListCreate: () => ok("priceListCreate", { priceList: { id: "tpl" } }),
    MoreCatalogCreate: ({ input }) => { made.push({ ...input }); return ok("catalogCreate", { catalog: { id: "gid://shopify/MarketCatalog/9" } }); },
    MoreCatalogStatus: ({ input }) => { Object.assign(made[0], input); return ok("catalogUpdate", {}); },
    MoreFixedPrices: () => ok("priceListFixedPricesAdd", {}), MorePublicationCreate: () => ok("publicationCreate", { publication: { id: "tp" } }), MorePublish: () => ok("publishablePublish", {}),
    ...over,
  });
  const r = await runEngine({ source, target, types: ["markets"], mode: "migrate" });
  return { r, status: made[0]?.status, line: r.logs.find((l) => /left as a draft/.test(l)) };
}
const no = (k) => () => ({ [k]: { userErrors: [{ message: "no" }] } });
test("a catalog copied in full is switched on", async () => {
  const { r, status, line } = await copyCatalog(catalog());
  assert.equal(status, "ACTIVE", r.logs.join("\n"));
  assert.equal(line, undefined);
  assert.equal((await copyCatalog(catalog({ status: "ARCHIVED" }))).status, "ARCHIVED");
  assert.equal((await copyCatalog(catalog({ priceList: null }))).status, "ACTIVE");
});
for (const [name, over] of Object.entries({
  "without its price list": { MorePriceListCreate: no("priceListCreate") },
  "without some fixed prices": { MoreFixedPrices: no("priceListFixedPricesAdd") },
  "without its product list": { MorePublicationCreate: no("publicationCreate") },
  "with an error half way": { MorePublish: () => { throw new Error("socket hang up"); } },
  "that can't be switched on": { MoreCatalogStatus: no("catalogUpdate") },
})) {
  test(`a catalog ${name} stays a draft, and the result says so`, async () => {
    const { r, status, line } = await copyCatalog(catalog(), over);
    assert.equal(status, "DRAFT");
    assert.ok(line, r.logs.join("\n"));
    assert.ok(r.failed > 0);
  });
}

// ── a copy cut off by a restart goes on by itself ───────────────────────────
const SHOP = "own.myshopify.com", FROM = "src.myshopify.com";
const waitFor = async (ok) => { for (const end = Date.now() + 8000; !ok() && Date.now() < end; ) await new Promise((f) => setImmediate(f)); };
function rig(row = {}, { verified = true, plan = "pro" } = {}) {
  const tables = Object.fromEntries("session subscription jobCreatedItem jobLogChunk mediaLink productLink syncBackup usageCounter syncSchedule pendingProductSync".split(" ").map((t) => [t, {}]));
  const old = new Date(Date.now() - 5 * 3600e3);
  const db = memoryDb({
    ...tables,
    subscription: { rows: [{ id: "s", shop: SHOP, plan, status: "active" }] },
    storeConnection: { rows: [{ id: "c", ownerShop: SHOP, sourceShop: FROM, codeVerified: verified }] },
    migrationJob: { rows: [{
      id: "j", shop: SHOP, sourceShop: FROM, mode: "migrate", dataTypes: "products", status: "running", createdAt: old,
      updatedAt: new Date(Date.now() - 180e3), resumeCount: 0, resumeJson: JSON.stringify({ productFilter: null, options: {} }),
      logJson: JSON.stringify(["first line"]), ...row,
    }] },
  });
  db.storeConnection.findUnique = async () => db.tables.storeConnection[0];
  stub.db = new Proxy(db, { get: (d, k) => d[k] ?? new Proxy({}, { get: () => async () => null }) });
  const target = targetStore([{ id: "gid://shopify/Product/1", handle: "p1", title: "P1", status: "ACTIVE", vs: [{ id: "V1", sku: "S1", price: "10.00", title: "Default Title", selectedOptions: [] }] }]);
  const sent = [];
  const real = target.graphql;
  target.graphql = (q, o) => { if (/mutation CreateProduct/.test(q)) sent.push(o.variables.product.handle); return real.call(target, q, o); };
  const source = sourceStore([item(1, "x"), item(2, "x")]);
  stub.admin = async (s) => ({ admin: s === FROM ? source : target });
  return { job: db.tables.migrationJob[0], sent, db };
}
test("a copy cut off by a restart goes on in the same row; what is there is not made twice", async () => {
  const J = await load("jobs.server.js");
  const { job, sent } = rig();
  await Promise.all([J.failStaleJobs(SHOP), J.failAllStaleJobs(), J.failStaleJobs(SHOP)]);
  await waitFor(() => job.finishedAt);
  assert.equal(job.status, "completed", job.logJson);
  assert.deepEqual(sent, ["p2"]);
  assert.equal(job.resumeCount, 1);
  const log = JSON.parse(job.logJson);
  assert.equal(log[0], "first line");
  assert.ok(log.some((l) => /goes on by itself/.test(l)));
});
test("a run is not started again a third time, when Stop was pressed, or when it is a preview, undo or instant sync", async () => {
  const J = await load("jobs.server.js");
  for (const [row, status] of [
    [{ resumeCount: 2 }, "failed"], [{ cancelRequested: true }, "stopped"], [{ mode: "dryrun" }, "failed"], [{ mode: "undo" }, "failed"],
    [{ instantSyncIds: '["1"]', mode: "sync" }, "failed"], [{ resumeJson: null }, "failed"],
  ]) {
    const { job, sent } = rig(row);
    await J.failStaleJobs(SHOP);
    await waitFor(() => job.finishedAt);
    assert.equal(job.status, status, JSON.stringify(row));
    assert.equal(sent.length, 0);
  }
});
test("a run doesn't go on when the stores were disconnected or the plan no longer covers it", async () => {
  const J = await load("jobs.server.js");
  for (const [row, opt, error] of [[{}, { verified: false }, /pairing was removed/], [{ dataTypes: "b2b" }, { plan: "free" }, /plan no longer/]]) {
    const { job, sent } = rig(row, opt);
    await J.failStaleJobs(SHOP);
    await waitFor(() => job.finishedAt);
    assert.equal(job.status, "failed");
    assert.match(job.error, error);
    assert.equal(sent.length, 0);
  }
});
test("the sync page names what is overwritten for good before the sync is started", async () => {
  const { overwrittenForGood } = await load("components/ProductFilterFields.jsx");
  assert.deepEqual(overwrittenForGood(["products", "inventory", "metaobjects", "translations"], true), ["Stock levels", "Metaobjects", "Translations"]);
  assert.deepEqual(overwrittenForGood(["products", "pages", "files"], false), ["Products", "Pages"]);
});
test("owner page: a store that only ran a preview doesn't count as having copied", async () => {
  const { loadOwnerDashboard } = await load("lib/owner-dashboard.server.js");
  const at = new Date(Date.now() - 5 * 86400e3);
  const counted = (w) => !w?.mode?.notIn?.includes("dryrun");
  const table = { findMany: async () => [], groupBy: async () => [] };
  stub.db = new Proxy({
    session: { findMany: async () => [{ shop: "a.myshopify.com", email: "a@b.co", accessToken: "x" }] },
    merchantContact: { findMany: async () => [{ shop: "a.myshopify.com", email: "a@b.co", installedAt: at }] },
    migrationJob: { findMany: async () => [], groupBy: async ({ where }) => (counted(where) ? [{ shop: "a.myshopify.com", status: "completed", _count: { _all: 1 }, _max: { createdAt: at }, _sum: {} }] : []) },
  }, { get: (d, k) => d[k] ?? table });
  const { rows } = await loadOwnerDashboard("7d");
  assert.equal(rows[0].jobsDone, 0);
  assert.equal(rows[0].stuck, true);
});
test("a text made to keep the search for images busy is done quickly", async () => {
  const { textImages } = await load("lib/text-images.js");
  const t = textImages({ gql: async () => ({ shop: { id: "gid://shopify/Shop/1" } }), sleep: async () => {} });
  const at = Date.now();
  for (const s of ["/".repeat(500000), "//a".repeat(170000)]) assert.equal((await t.move(s)).html, s);
  assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
});
