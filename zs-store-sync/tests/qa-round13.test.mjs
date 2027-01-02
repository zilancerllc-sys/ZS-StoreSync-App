// Round 13: a copy cut off by a restart goes on behind its last item (nothing
// is written or billed twice), and images in texts of stores synced both ways.
import test from "node:test";
import assert from "node:assert/strict";
import { stub, client, conn, load, opName, product, runEngine, sourceStore, targetStore, variant } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const SHOP = "own.myshopify.com", FROM = "src.myshopify.com";
const until = async (ok) => { for (const end = Date.now() + 9000; !ok() && Date.now() < end; ) await new Promise((f) => setImmediate(f)); assert.ok(ok(), "nothing happened for 9 seconds"); };
const ok = (k, v = {}) => ({ [k]: { ...v, userErrors: [] } });

// Starts a run on one server, which dies right when `op` is sent the nth time:
// Shopify has done it (or not: lost), the answer never comes. Another server
// then goes on with the run. between(): what happens on the store meanwhile.
async function crash({ types, mode = "migrate", source, target, op, nth = 1, lost = false, between, times = 1, plan = "pro" }) {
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

// ── stock ───────────────────────────────────────────────────────────────────
function stock(n) {
  const here = new Map(Array.from({ length: n }, (_, i) => [`T${i + 1}`, 0]));
  const source = client({
    Locations: { locations: conn([{ id: "L", name: "Shop" }]) },
    SourceInventory: { inventoryItems: conn(Array.from({ length: n }, (_, i) => ({
      id: `gid://shopify/InventoryItem/${i + 1}`, tracked: true, variants: { nodes: [{ title: "D", sku: `S${i + 1}`, product: { handle: `p${i + 1}`, title: `P${i + 1}` } }] },
      inventoryLevels: conn([{ location: { name: "Shop" }, quantities: [{ name: "available", quantity: 10 }] }]),
    }))) },
  });
  const target = client({
    Locations: { locations: conn([{ id: "TL", name: "Shop" }]) },
    TargetVariantStock: ({ handle }) => ({ productByHandle: { variants: conn([{ title: "D", sku: `S${handle.slice(1)}`, inventoryItem: { id: `T${handle.slice(1)}`, tracked: true } }]) } }),
    StockHere: ({ id }) => ({ inventoryItem: { inventoryLevels: conn([{ location: { id: "TL" }, quantities: [{ quantity: here.get(id) }] }]) } }),
    SetStock: ({ input }) => { for (const q of input.quantities) here.set(q.inventoryItemId, q.quantity); return ok("inventorySetQuantities"); },
  });
  return { here, source, target };
}
const written = (r) => r.sent("SetStock").flatMap((v) => v.input.quantities.map((q) => q.inventoryItemId));

test("stock: what was sold here after it was copied stays sold, each level is written and billed once", async () => {
  const s = stock(5);
  const r = await crash({ types: ["inventory"], ...s, op: "SetStock", nth: 3, between: () => { s.here.set("T1", 7); s.here.set("T2", 4); } });
  assert.equal(r.job.status, "completed", r.log.join("\n"));
  assert.deepEqual([...s.here.values()], [7, 4, 10, 10, 10]);
  assert.deepEqual(written(r), ["T1", "T2", "T3", "T4", "T5"]);
  assert.deepEqual(r.used, { inventory: 5 });
  assert.match(r.job.summary, /^0 created · 5 updated · 0 skipped · 0 failed · interrupted once/);
  assert.equal(r.job.resumeJson, null);
  assert.equal(r.rows, 0);
});
test("stock: the level that was being written and sold since is not written again, and named", async () => {
  const s = stock(3);
  const r = await crash({ types: ["inventory"], ...s, op: "SetStock", nth: 2, between: () => s.here.set("T2", 9) });
  assert.deepEqual([...s.here.values()], [10, 9, 10]);
  assert.equal(r.job.failedCount, 1);
  assert.ok(r.has(/Stock not certain: P2 \/ D/), r.log.join("\n"));
  assert.deepEqual(r.used, { inventory: 2 });
});
test("stock: interrupted twice, still each level once; the summary says twice", async () => {
  const s = stock(6);
  const r = await crash({ types: ["inventory"], ...s, op: "SetStock", nth: 2, times: 2 });
  assert.deepEqual(written(r).sort(), ["T1", "T2", "T3", "T4", "T5", "T6"]);
  assert.deepEqual(r.used, { inventory: 6 });
  assert.match(r.job.summary, /interrupted twice/);
});

// ── everything else a sync writes again ─────────────────────────────────────
const P = (i) => ({ id: `gid://shopify/Page/${i}`, handle: `p${i}`, title: `P${i}`, body: "from the source", isPublished: true, publishedAt: null, templateSuffix: null, metafields: conn([]) });
function pagesTo() {
  const here = new Map([1, 2, 3].map((i) => [`H${i}`, "old"]));
  return {
    here, source: client({ Pages: { pages: conn([1, 2, 3].map(P)) } }),
    target: client({
      TargetPages: { pages: conn([1, 2, 3].map((i) => ({ id: `H${i}`, handle: `p${i}` }))) },
      BackupPage: ({ id }) => ({ page: { id, title: "t", handle: "h", body: here.get(id), isPublished: true, metafields: conn([]) } }),
      UpdatePage: ({ id, page }) => { here.set(id, page.body); return ok("pageUpdate", { page: { id } }); },
    }),
  };
}
test("sync: a page the merchant changed after it was synced isn't written over by the part after a restart", async () => {
  const s = pagesTo();
  const r = await crash({ types: ["pages"], mode: "sync", ...s, op: "UpdatePage", nth: 2, between: () => s.here.set("H1", "changed here") });
  assert.equal(r.job.status, "completed", r.log.join("\n"));
  assert.deepEqual([...s.here.values()], ["changed here", "from the source", "from the source"]);
  assert.match(r.job.summary, /3 updated/);
});
test("sync: a data type that was finished is not gone through again", async () => {
  const s = pagesTo();
  const R = [1, 2].map((i) => ({ id: `gid://shopify/UrlRedirect/${i}`, path: `/a${i}`, target: `/b${i}` }));
  s.source.graphql = ((real) => async (q, o) => (opName(q) === "Redirects" ? { json: async () => ({ data: { urlRedirects: conn(R) } }) } : real.call(s.source, q, o)))(s.source.graphql);
  s.target.graphql = ((real) => async (q, o) => (opName(q) === "CreateRedirect" ? { json: async () => ({ data: ok("urlRedirectCreate", { urlRedirect: { id: `gid://shopify/UrlRedirect/9${o.variables.redirect.path.slice(2)}` } }) }) } : real.call(s.target, q, o)))(s.target.graphql);
  const r = await crash({ types: ["pages", "redirects"], mode: "sync", ...s, op: "CreateRedirect", nth: 2, lost: true, between: () => s.here.set("H3", "changed here") });
  assert.equal(r.sent("UpdatePage").length, 3);
  assert.equal(s.here.get("H3"), "changed here");
  assert.deepEqual(r.sent("CreateRedirect").map((v) => v.redirect.path), ["/a1", "/a2", "/a2"]); // the 2nd never reached Shopify
  assert.match(r.job.summary, /2 created · 3 updated|2 new · 3 updated/);
  assert.equal(r.used.redirects, 2);
});

// The store holds what it was told; each row: [data type, mode, the write,
// source handlers, target handlers, writes that must reach the store].
const two = (f) => conn([1, 2, 3].map(f));
const money = { shopMoney: { amount: "5.0", currencyCode: "USD" } };
const KINDS = [
  ["customers", "sync", "CustomerUpdate", {
    Customers: { customers: two((i) => ({ id: `gid://shopify/Customer/${i}`, firstName: "New", email: `c${i}@x.co`, tags: [], addresses: [], metafields: conn([]), defaultEmailAddress: { emailAddress: `c${i}@x.co` } })) },
  }, {
    TargetCustomerStateByEmail: ({ identifier }) => ({ customerByIdentifier: { id: `gid://shopify/Customer/9${identifier.emailAddress[1]}`, addresses: [] } }),
    CustomerUpdate: ok("customerUpdate", { customer: { id: "x" } }), TagsAdd: ok("tagsAdd"),
  }, (v) => v.input.id],
  ["metaobjects", "sync", "ObjUpsert", {
    Defs: { metaobjectDefinitions: conn([{ id: "gid://shopify/MetaobjectDefinition/1", type: "t", name: "T", fieldDefinitions: [{ key: "a", name: "A", type: { name: "single_line_text_field" } }] }]) },
    SourceDef: { metaobjectDefinition: { id: "gid://shopify/MetaobjectDefinition/1", type: "t", name: "T", fieldDefinitions: [{ key: "a", name: "A", type: { name: "single_line_text_field" } }] } },
    Objs: { metaobjects: two((i) => ({ id: `gid://shopify/Metaobject/${i}`, handle: `h${i}`, fields: [{ key: "a", value: "new" }] })) },
  }, {
    TargetDefByType: { metaobjectDefinitionByType: { id: "gid://shopify/MetaobjectDefinition/9", fieldDefinitions: [{ key: "a" }] } }, TargetDefFields: { metaobjectDefinition: { id: "x", fieldDefinitions: [{ key: "a" }] } },
    TMetaobjectByHandle: ({ handle }) => ({ metaobjectByHandle: { id: `gid://shopify/Metaobject/9${handle.handle[1]}` } }),
    ObjCreate: { metaobjectCreate: { userErrors: [{ message: "Handle has already been taken" }] } },
    ObjUpsert: ({ handle }) => ok("metaobjectUpsert", { metaobject: { id: `gid://shopify/Metaobject/9${handle.handle[1]}` } }),
  }, (v) => v.handle.handle],
  ["translations", "sync", "RegisterTranslations", {
    ShopLocales: { shopLocales: [{ locale: "en", primary: true, published: true }, { locale: "fr", primary: false, published: true }] },
    SourceTranslations: ({ type }) => ({ translatableResources: type === "SHOP_POLICY" ? two((i) => ({ resourceId: `gid://shopify/ShopPolicy/${i}`, translatableContent: [{ key: "body", digest: `d${i}` }], translations: [{ key: "body", value: "neu" }] })) : conn([]) }),
  }, {
    ShopLocales: { shopLocales: [{ locale: "en", primary: true, published: true }, { locale: "fr", primary: false, published: true }] },
    TargetTranslatableList: ({ type }) => ({ translatableResources: type === "SHOP_POLICY" ? two((i) => ({ resourceId: `gid://shopify/ShopPolicy/9${i}`, translatableContent: [{ key: "body", digest: `d${i}` }], translations: [] })) : conn([]) }),
    RegisterTranslations: ok("translationsRegister"),
  }, (v) => v.resourceId],
];
for (const [type, mode, op, from, to, key] of KINDS) {
  test(`${type}: after a restart only the item that was being written is sent again, and each is billed at most once`, async () => {
    const r = await crash({ types: [type], mode, source: client(from), target: client(to), op, nth: 2 });
    const sent = r.sent(op).map(key);
    assert.equal(new Set(sent).size, 3, r.log.join("\n"));
    assert.deepEqual(sent, [sent[0], sent[1], sent[1], sent[3]]);
    assert.equal(r.job.status, "completed", r.log.join("\n"));
    assert.match(r.job.summary, /^0 (created|new) · 3 updated/);
    assert.ok((r.used[type] || 0) <= 3);
  });
}
test("automatic discounts and orders: the one made just before the restart is found, not made again", async () => {
  const made = [];
  const D = two((i) => ({ id: `gid://shopify/DiscountAutomaticNode/${i}`, discount: { __typename: "DiscountAutomaticBasic", title: `D${i}`, status: "ACTIVE", startsAt: "2026-01-01T00:00:00Z", combinesWith: {}, context: { __typename: "DiscountBuyerSelectionAll" }, customerGets: { items: { __typename: "AllDiscountItems" }, value: { __typename: "DiscountPercentage", percentage: 0.1 } } } }));
  const r = await crash({
    types: ["discounts"], op: "CreateAutoDiscount", nth: 2, source: client({ Discounts: { discountNodes: D } }),
    target: client({
      TargetAutoDiscounts: () => ({ discountNodes: conn(made.map((title) => ({ discount: { __typename: "DiscountAutomaticBasic", title } }))) }),
      CreateAutoDiscount: ({ automaticBasicDiscount: d }) => { made.push(d.title); return ok("discountAutomaticBasicCreate", { automaticDiscountNode: { id: `gid://shopify/DiscountAutomaticNode/9${made.length}` } }); },
    }),
  });
  assert.deepEqual(made, ["D1", "D2", "D3"], r.log.join("\n"));
  const orders = [];
  const line = { id: "gid://shopify/LineItem/1", title: "T", quantity: 1, currentQuantity: 1, originalUnitPriceSet: money, discountedUnitPriceSet: money, taxLines: [], customAttributes: [], discountAllocations: [] };
  const o = await crash({
    types: ["orders"], op: "OrderCreate", nth: 2,
    source: client({ Orders: { orders: two((i) => ({ id: `gid://shopify/Order/${i}`, name: `#${i}`, tags: [], currencyCode: "USD", processedAt: "2026-01-01T00:00:00Z", displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED", transactions: [], customAttributes: [], taxLines: [], discountCodes: [], shippingLines: conn([]), lineItems: conn([line]) })) } }),
    target: client({
      AppScopes: { currentAppInstallation: { accessScopes: [{ handle: "write_orders" }, { handle: "read_all_orders" }] } },
      OrderByName: ({ q }) => ({ orders: conn(orders.filter((x) => x.tags.some((t) => q.includes(t)))) }),
      CreatedTags: ({ ids }) => ({ nodes: orders.filter((x) => ids.includes(x.id)) }),
      OrderCreate: ({ order }) => { orders.push({ id: `gid://shopify/Order/9${orders.length}`, tags: order.tags, name: "x" }); return ok("orderCreate", { order: orders.at(-1) }); },
    }),
  });
  assert.equal(orders.length, 3, o.log.join("\n"));
  assert.equal(o.used.orders, 3, o.log.join("\n"));
});

const goods = (n) => Array.from({ length: n }, (_, i) => product({ id: `gid://shopify/Product/${i + 1}`, handle: `p${i + 1}`, title: `P${i + 1}`, variants: [variant({ id: `v${i + 1}`, sku: `S${i + 1}` })] }));
for (const [name, op, lost] of [["was made, its answer lost", "CreateProduct", false], ["never reached Shopify", "CreateProduct", true], ["was half done", "VariantsBulkUpdate", true]]) {
  test(`products: one that ${name} when the server stopped is made, counted and billed once`, async () => {
    const target = targetStore([]);
    const r = await crash({ types: ["products"], source: sourceStore(goods(5)), target, op, nth: 3, lost });
    assert.deepEqual(target.show().sort(), [1, 2, 3, 4, 5].map((i) => `p${i}|P${i}|S${i}=10.00`), r.log.join("\n"));
    assert.equal(r.used.products, 5, JSON.stringify([r.used, r.job.summary, r.log]));
    assert.match(r.job.summary, /^5 created · 0 updated · 0 skipped · 0 failed/);
  });
}
test("the plan's monthly limit holds across restarts", async () => {
  const target = targetStore([]);
  const r = await crash({ types: ["products"], plan: "free", source: sourceStore(goods(60)), target, op: "CreateProduct", nth: 12, lost: true, times: 2 });
  assert.equal(target.products.length, 30);
  assert.equal(r.used.products, 30);
  assert.match(r.job.summary, /plan limit reached/);
});

test("theme: the copy made before the restart is finished, no second one is made", async () => {
  const file = { filename: "templates/index.json", size: 2, body: { __typename: "OnlineStoreThemeFileBodyText", content: "{}" } };
  const themes = [{ id: "gid://shopify/OnlineStoreTheme/1", name: "Dawn", role: "MAIN", themeStoreId: 887, processing: false }];
  const common = { ThemeFiles: { theme: { files: conn([file]) } }, MenuHandles: { menus: { nodes: [] } } };
  const source = client({ ...common, Themes: { themes: { nodes: [{ ...themes[0] }] } } });
  const target = client({
    ...common, Themes: () => ({ themes: { nodes: themes } }), ThemeStatus: ({ id }) => ({ theme: { id, processing: false } }),
    ThemeDuplicate: ({ name }) => { const t = { id: `gid://shopify/OnlineStoreTheme/${themes.length + 1}`, name, role: "UNPUBLISHED", processing: false }; themes.push(t); return ok("themeDuplicate", { newTheme: t }); },
    ThemeFilesUpsert: ok("themeFilesUpsert", { upsertedThemeFiles: [{ filename: file.filename }] }),
  });
  for (const op of ["ThemeDuplicate", "ThemeFilesUpsert"]) {
    themes.splice(1);
    const r = await crash({ types: ["theme"], source, target, op });
    assert.equal(themes.length, 2, r.log.join("\n"));
    assert.equal(r.job.status, "completed", r.log.join("\n"));
    assert.deepEqual(r.used, { theme: 1 });
  }
});

// ── catalogs cut off by a restart ───────────────────────────────────────────
function catalogs(kind) {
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
for (const kind of ["markets", "b2b"]) {
  for (const op of ["MoreCatalogCreate", "MoreFixedPrices", "MorePublish"]) {
    test(`${kind}: a catalog cut off at ${op} is finished after the restart, once`, async () => {
      const c = catalogs(kind);
      const r = await crash({ ...c, op });
      assert.equal(r.job.status === "failed", false, r.log.join("\n"));
      if (op === "MoreCatalogCreate") {
        // its answer was lost, so it could be the merchant's: left, and said
        assert.ok(c.here.some((x) => x.status === "ACTIVE") || r.has(/draft/), r.log.join("\n"));
      } else {
        assert.deepEqual(c.here.map((x) => x.status), ["ACTIVE"], r.log.join("\n"));
      }
    });
  }
  test(`${kind}: a catalog this app left as a draft in an earlier run counts as failed and is named; one of the merchant's is only named`, async () => {
    const c = catalogs(kind);
    await runEngine({ source: c.source, target: c.target, types: [kind], mode: "migrate" });
    assert.equal(c.here.length, 1);
    c.here[0].status = "DRAFT";
    for (const [ids, failed] of [[[c.here[0].id], 1], [[], 0]]) {
      const r = await runEngine({ source: c.source, target: c.target, types: [kind], mode: "migrate", isCreatedItem: async (gid) => ids.includes(gid) });
      assert.equal(r.failed, failed, r.logs.join("\n"));
      assert.ok(r.logs.some((l) => /draft/.test(l)), r.logs.join("\n"));
      assert.equal(c.here[0].status, "DRAFT");
    }
  });
}

// ── images in texts ─────────────────────────────────────────────────────────
// one table of links for both directions, as in the database
function pairLinks() {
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
function storeWithFiles(num) {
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
test("two stores synced both ways: each image is copied once, and the first store's text never changes", async () => {
  const A = storeWithFiles(1), B = storeWithFiles(2), links = pairLinks();
  A.html = A.first;
  A.products.push({ id: "gid://shopify/Product/10", handle: "p", title: "P", status: "ACTIVE", vs: [{ id: "V1", sku: "S", price: "10.00", title: "Default Title", selectedOptions: [] }] });
  for (let i = 0; i < 4; i++) {
    await runEngine({ source: A.source(), target: B.target, mode: "sync", mediaLinks: links("ab") });
    await runEngine({ source: B.source(), target: A.target, mode: "sync", mediaLinks: links("ba") });
    assert.equal(A.html, A.first);
  }
  assert.deepEqual([A.files, B.files], [0, 1]);
  // an image added on the second store goes the other way, once
  B.html += `<img src="https://cdn.shopify.com${B.folder}new.png?v=3">`;
  for (let i = 0; i < 3; i++) {
    await runEngine({ source: B.source(), target: A.target, mode: "sync", mediaLinks: links("ba") });
    await runEngine({ source: A.source(), target: B.target, mode: "sync", mediaLinks: links("ab") });
  }
  assert.deepEqual([A.files, B.files], [1, 1]);
  assert.ok(A.html.startsWith(A.first));
  assert.ok(B.html.includes("new.png?v=3"));
});
test("the links in the database: the way back is noted once and never overwrites one that is there", async () => {
  const { mediaLinks } = await load("lib/media-links.server.js");
  const db = memoryDb({ mediaLink: { unique: [["shop", "sourceShop", "sourceMediaId"]] } });
  const ab = mediaLinks(db, { shop: "b", sourceShop: "a" }), ba = mediaLinks(db, { shop: "a", sourceShop: "b" });
  await ab.saveBack([{ sourceId: "x", targetId: "url:1" }]);
  await ab.saveBack([{ sourceId: "x", targetId: "url:2" }]);
  assert.deepEqual([...(await ba.load(["x"]))], [["x", "url:1"]]);
  assert.equal((await ab.load(["x"])).size, 0);
});
for (const how of ["Files can't be read", "Stop is pressed"]) {
  test(`a text whose images are here already stays as it is when ${how}`, async () => {
    const A = storeWithFiles(1), B = storeWithFiles(2), links = pairLinks();
    A.html = A.first;
    const run = (o) => runEngine({ source: A.source(), target: B.target, mode: "sync", mediaLinks: links("ab"), ...o });
    await run();
    const good = B.html;
    assert.ok(good.includes(B.folder));
    let stop = false;
    if (how.startsWith("Files")) B.down = true;
    else {
      const real = B.target.graphql;
      B.target.graphql = (q, o) => { if (["ByHandle", "ProductById"].includes(opName(q))) stop = true; return real.call(B.target, q, o); };
    }
    const r = await run({ shouldStop: () => stop });
    assert.equal(B.html, good);
    if (B.down) assert.ok(r.logs.some((l) => /^⚠ 1 text\(s\) already on this store were left as they are/.test(l)), r.logs.join("\n"));
  });
}
test("the images of many texts are waited for together, and no lookup asks for more than 250", async () => {
  const A = storeWithFiles(1), B = storeWithFiles(2), links = pairLinks();
  const img = (i, n) => Array.from({ length: n }, (_, k) => `<img src="https://cdn.shopify.com${A.folder}t${i}-${k}.png?v=1">`).join("");
  const items = (n, per) => Array.from({ length: n }, (_, i) => product({ id: `gid://shopify/Product/${i + 1}`, handle: `p${i}`, title: `P${i}`, descriptionHtml: img(i, per), variants: [variant({ id: `v${i}`, sku: `S${i}` })] }));
  await runEngine({ source: A.source(items(50, 2)), target: B.target, mode: "sync", mediaLinks: links("ab") });
  assert.equal(B.files, 100);
  assert.ok(B.waits <= 6, `${B.waits} waits for 50 texts`);
  const C = storeWithFiles(3);
  await runEngine({ source: A.source(items(1, 600)), target: C.target, mode: "sync", mediaLinks: pairLinks()("ab") });
  assert.equal(C.files, 600);
  assert.ok(!C.html.includes(A.folder));
});
test("a source store's redaction takes what a run keeps for going on", async () => {
  const seen = [];
  stub.db = new Proxy({ $transaction: async (x) => (typeof x === "function" ? x(stub.db) : Promise.all(x)) }, { get: (d, k) => d[k] ?? new Proxy({}, { get: (_, f) => async (a) => { seen.push([k, f, a]); return f === "findMany" ? [] : { count: 0 }; } }) });
  const M = await load("lib/redact-shop.server.js");
  await Object.values(M).find((f) => typeof f === "function")("src.myshopify.com").catch(() => {});
  const jobs = seen.filter(([k, f]) => k === "migrationJob" && f === "updateMany").map(([, , a]) => a.data);
  assert.ok(jobs.some((d) => "logJson" in d && d.resumeJson === null), JSON.stringify(jobs));
});
