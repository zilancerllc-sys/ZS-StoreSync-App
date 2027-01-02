// Round 12: images inside texts, catalogs that couldn't be copied in full, and
// copies that go on by themselves after a restart.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, load, product, runEngine, sourceStore, targetStore, variant } from "./helpers/engine-harness.mjs";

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
  const own = "https://cdn.shopify.com/s/files/1/0011/files/own-";
  assert.equal(created[1], `<p>x</p><img src="${own}1.png?width=300"><img src='${own}1.png?v=5'><img src="${own}2.png?v=5"><img src="https://other.example/c.png"><img src="https://cdn.shopify.com/s/files/1/0999/files/d.png">`);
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
