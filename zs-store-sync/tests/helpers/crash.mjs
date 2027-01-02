// A copy on a server that dies in the middle and goes on on another one, and
// the stores those tests use.
import assert from "node:assert/strict";
import { stub, client, conn, load, opName, product, sourceStore, targetStore, variant } from "./engine-harness.mjs";
import { memoryDb } from "./memory-db.mjs";

export const SHOP = "own.myshopify.com", FROM = "src.myshopify.com";
export const until = async (ok) => { for (const end = Date.now() + 9000; !ok() && Date.now() < end; ) await new Promise((f) => setImmediate(f)); assert.ok(ok(), "nothing happened for 9 seconds"); };
export const ok = (k, v = {}) => ({ [k]: { ...v, userErrors: [] } });

// Starts a run on one server, which dies right when `op` is sent the nth time:
// Shopify has done it (or not: lost), the answer never comes. Another server
// then goes on with the run. between(): what happens on the store meanwhile.
export async function crash({ types, mode = "migrate", source, target, op, nth = 1, lost = false, between, times = 1, plan = "pro" }) {
  const tables = Object.fromEntries("session jobCreatedItem jobLogChunk mediaLink productLink syncBackup usageCounter syncSchedule pendingProductSync migrationJob".split(" ").map((t) => [t, {}]));
  const db = memoryDb({
    ...tables, jobProgress: { unique: [["jobId", "seq"]] },
    subscription: { rows: [{ id: "s", shop: SHOP, plan, status: "active", usageJson: "{}", periodStart: new Date() }] },
    storeConnection: { rows: [{ id: "c", ownerShop: SHOP, sourceShop: FROM, codeVerified: true }] },
  });
  db.storeConnection.findUnique = async () => db.tables.storeConnection[0];
  db.$queryRaw = async () => [1];
  stub.db = new Proxy(db, { get: (d, k) => d[k] ?? new Proxy({}, { get: () => async () => null }) });
  let server = 1;
  let hit = 0;
  let down = null;
  const sent = [];
  // the answers a server that is gone waits for; given when the test is over
  const waiting = [];
  const over = [];
  const write = db.migrationJob.updateMany;
  db.migrationJob.updateMany = async (a) => { const r = await write(a); if (a.data.finishedAt) over.push(a.where.resumeCount); return r; };
  const admin = (of) => ({
    graphql: async (q, o) => {
      const mine = of.server;
      if (mine !== server || down === mine) await new Promise((_, no) => waiting.push(() => no(new Error("dead"))));
      if (of.a === target && /mutation/.test(q)) sent.push([opName(q), structuredClone(o?.variables)]);
      if (of.a === target && opName(q) === op && mine <= times && ++hit === nth) {
        if (!lost) await target.graphql(q, o);
        down = mine;
        hit = 0;
        await new Promise((_, no) => waiting.push(() => no(new Error("dead"))));
      }
      return of.a.graphql(q, o);
    },
  });
  stub.admin = async (s) => ({ admin: admin({ a: s === FROM ? source : target, server }) });
  const J1 = await load("jobs.server.js");
  const limits = Object.fromEntries(types.map((t) => [t, Infinity]));
  await J1.startMigrationJob({ shop: SHOP, sourceShop: FROM, mode, types, limits });
  const job = db.tables.migrationJob[0];
  for (let i = 1; i <= times; i++) {
    await until(() => down === i || job.finishedAt);
    assert.equal(down, i, `the run never got to ${op}: ${job.logJson}`);
    server = i + 1;
    job.updatedAt = new Date(Date.now() - 3600e3);
    await between?.();
    const J = await load(`jobs.server.js?server=${i + 1}`);
    await J.failStaleJobs(SHOP);
  }
  await until(() => job.finishedAt);
  const result = structuredClone(job);
  const rows = db.tables.jobProgress.length;
  const log = [...db.tables.jobLogChunk.flatMap((c) => JSON.parse(c.linesJson)), ...JSON.parse(job.logJson)];
  const used = JSON.parse(db.tables.subscription[0].usageJson);
  const end = setInterval(() => waiting.splice(0).forEach((f) => f()), 1);
  await until(() => over.length > times);
  clearInterval(end);
  assert.deepEqual(job, result); // the old server changed nothing in it
  return { job: result, rows, db, sent: (n) => sent.filter(([x]) => x === n).map(([, v]) => v), log, has: (re) => log.some((l) => re.test(l)), used };
}

export const goods = (n) => Array.from({ length: n }, (_, i) => product({ id: `gid://shopify/Product/${i + 1}`, handle: `p${i + 1}`, title: `P${i + 1}`, variants: [variant({ id: `v${i + 1}`, sku: `S${i + 1}` })] }));

export function catalogs(kind) {
  const cat = { id: "gid://shopify/Catalog/1", title: "EU", status: "ACTIVE", priceList: { id: "pl", name: "EU", currency: "EUR", parent: { adjustment: { type: "PERCENTAGE_INCREASE", value: 10 } } }, publication: { id: "pub", autoPublish: false } };
  const here = [];
  const M = { id: "gid://shopify/Market/1", name: "EU", handle: "eu", primary: false, status: "ACTIVE", type: "REGION" };
  const C = { id: "gid://shopify/Company/1", name: "Acme", externalId: "X1" };
  const loc = { id: "gid://shopify/CompanyLocation/1", name: "Main", catalogs: conn([cat]), metafields: conn([]) };
  const markets = [], companies = [];
  const prices = {
    MorePrices: { priceList: { prices: conn([{ price: { amount: "5", currencyCode: "EUR" }, compareAtPrice: null, variant: { title: "D", sku: "S", product: { handle: "p" } } }]) } },
    MorePubProducts: { publication: { products: conn([{ handle: "p" }]) } },
  };
  const source = client({
    ...prices, MoreMarkets: { markets: conn([M]) }, MoreMarket: { market: { ...M, conditions: null, catalogs: conn([cat]), webPresences: conn([]), metafields: conn([]) } },
    MoreCompanies: { companies: conn([C]) }, MoreCompany: { company: { ...C, metafields: conn([]), locations: conn([loc]), contacts: conn([]) } },
    MoreCompanyLocations: { company: { locations: conn([loc]) } }, MoreCompanyContacts: { company: { contacts: conn([]) } },
  });
  const list = () => conn(here.map((c) => ({ id: c.id, title: c.title, status: c.status })));
  const target = client({
    MoreMarkets: () => ({ markets: conn(markets) }), MoreWebPresences: { webPresences: conn([]) }, MoreLocales: { shopLocales: [] },
    MoreMarketCatalogTitles: () => ({ market: { catalogs: list() } }), MoreLocationCatalogTitles: () => ({ catalogs: list() }),
    MoreMarketCreate: () => { markets.push({ ...M, id: "gid://shopify/Market/9" }); return ok("marketCreate", { market: markets[0] }); },
    MoreCompanies: () => ({ companies: conn(companies) }),
    MoreCompanyCreate: () => { companies.push({ ...C, id: "gid://shopify/Company/9" }); return ok("companyCreate", { company: companies[0] }); },
    MoreTargetCompanyParts: { company: { contactRoles: conn([]) } }, MoreTargetCompanyLocations: { company: { locations: conn([{ id: "gid://shopify/CompanyLocation/9", name: "Main" }]) } },
    MoreTV: { productByHandle: { id: "gid://shopify/Product/1", variants: conn([{ id: "V", title: "D", sku: "S" }]) } },
    MorePriceListCreate: ok("priceListCreate", { priceList: { id: "gid://shopify/PriceList/9" } }),
    MoreCatalogCreate: ({ input }) => { const c = { ...input, id: `gid://shopify/Catalog/${90 + here.length}` }; here.push(c); return ok("catalogCreate", { catalog: { id: c.id } }); },
    MoreCatalogStatus: ({ id, input }) => { Object.assign(here.find((c) => c.id === id), input); return ok("catalogUpdate"); },
    MoreCatalogDelete: ({ id }) => { here.splice(here.findIndex((c) => c.id === id), 1); return ok("catalogDelete", { deletedId: id }); },
    MoreFixedPrices: ok("priceListFixedPricesAdd"), MorePublicationCreate: ok("publicationCreate", { publication: { id: "tp" } }), MorePublish: ok("publishablePublish"),
    MoreCatalogContext: ok("catalogContextUpdate"),
  });
  return { types: [kind], source, target, here };
}
// one table of links for both directions, as in the database
export function pairLinks() {
  const m = new Map();
  return (dir) => {
    const back = dir === "ab" ? "ba" : "ab";
    return {
      load: async (ids) => { assert.ok(ids.length <= 250, `${ids.length} ids in one lookup`); return new Map(ids.filter((i) => m.has(dir + i)).map((i) => [i, m.get(dir + i)])); },
      save: async (l) => l.forEach((x) => m.set(dir + x.sourceId, x.targetId)),
      saveBack: async (l) => l.forEach((x) => m.has(back + x.sourceId) || m.set(back + x.sourceId, x.targetId)),
    };
  };
}
export function storeWithFiles(num) {
  const folder = `/s/files/1/0000/0000/000${num}/files/`;
  const s = { num, files: 0, waits: 0, html: "", writes: 0, folder, first: `<img src="https://cdn.shopify.com${folder}orig.png?v=9">`, down: false, products: [] };
  s.common = {
    TextImagesShop: { shop: { id: `gid://shopify/Shop/${num}`, myshopifyDomain: `s${num}.myshopify.com`, primaryDomain: { host: `s${num}.com` } } },
    TextImagesCreate: ({ files }) => ok("fileCreate", { files: files.map(() => ({ id: `gid://shopify/MediaImage/${num}${++s.files}` })) }),
    TextImagesReady: ({ ids }) => {
      if (s.down) throw new Error("bad gateway");
      assert.ok(ids.length <= 250, `${ids.length} ids in one lookup`);
      s.waits++;
      return { nodes: ids.map((id) => ({ id, fileStatus: "READY", image: { url: `https://cdn.shopify.com${folder}i${id.split("/").pop()}.png?v=1` } })) };
    },
  };
  s.source = (items) => sourceStore(items || [product({ id: `gid://shopify/Product/${num}0`, handle: "p", title: "P", descriptionHtml: s.html, variants: [variant({ id: `v${num}`, sku: "S" })] })], s.common);
  s.target = targetStore(s.products, s.common);
  const real = s.target.graphql;
  s.target.graphql = (q, o) => {
    const p = o?.variables?.product;
    if (/mutation (Create|Update)Product\b/.test(q) && p?.descriptionHtml !== undefined) { s.writes++; s.html = p.descriptionHtml; }
    return real.call(s.target, q, o);
  };
  return s;
}
