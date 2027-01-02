// Loading, Stop, the plan limit and what is said about them.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, product, variant, sourceStore, targetStore, runEngine } from "./helpers/engine-harness.mjs";

const mug = (n) => product({ id: `S${n}`, handle: `mug-${n}`, title: `Mug ${n}`, variants: [variant({ sku: `M${n}`, price: "5.00" })] });
function pagedSource(pageCount) {
  const read = [];
  const s = sourceStore([], {
    Products: ({ cursor }) => {
      const i = Number(cursor || 0);
      read.push(i);
      return { products: { ...conn([mug(i * 2 + 1), mug(i * 2 + 2)]), pageInfo: { hasNextPage: i + 1 < pageCount, endCursor: String(i + 1) } } };
    },
  });
  return { s, read };
}

test("the catalogue is read page by page: nothing past the plan limit is loaded", async () => {
  const { s, read } = pagedSource(50);
  const t = targetStore([]);
  const r = await runEngine({ source: s, target: t, mode: "migrate", limits: { products: 3 } });
  assert.equal(r.created, 3);
  assert.equal(read.length, 2);
});

test("Stop works while a long list is still loading, and isn't a failure", async () => {
  let reads = 0;
  const s = client({
    Customers: () => ({ customers: { ...conn([]), pageInfo: { hasNextPage: true, endCursor: "x" } } }),
    Redirects: () => { reads++; return { urlRedirects: { ...conn([{ id: "r", path: "/a", target: "/b" }]), pageInfo: { hasNextPage: reads < 500, endCursor: "x" } } }; },
  });
  const t = client({});
  const r = await runEngine({ source: s, target: t, types: ["redirects"], shouldStop: () => reads >= 3 });
  assert.ok(reads >= 1 && reads < 10, `${reads} pages read`);
  assert.equal(r.stopped, true);
  assert.equal(r.failed, 0);
});

test("images of products the plan limit left out aren't said to be copied", async () => {
  const f = (n) => ({ id: `F${n}`, alt: "", fileStatus: "READY", image: { url: `https://cdn.shopify.com/s/files/p${n}.jpg` }, mimeType: "image/jpeg" });
  const s = sourceStore([mug(1), mug(2)], { Files: { files: conn([f(1), f(2)]) }, FilesInProducts: { files: conn([{ id: "F1" }, { id: "F2" }]) } });
  const t = targetStore([], { Files: { files: conn([]) }, TargetFiles: { files: conn([]) } });
  const r = await runEngine({ source: s, target: t, mode: "migrate", types: ["products", "files"], limits: { products: 1, files: 1000 } });
  assert.ok(!r.logs.some((l) => /they are copied with their products/.test(l)));
  assert.ok(r.logs.some((l) => /not every product was copied/.test(l) && /only Files/.test(l)), r.logs.join("\n"));
});

test("stock levels: a quantity Shopify didn't give is never written as 0", async () => {
  const s = client({
    Locations: { locations: conn([{ id: "LS", name: "Main" }]) },
  });
  const real = s.graphql;
  s.graphql = (q, o) => (/inventoryItems\(/.test(q)
    ? Promise.resolve({ json: async () => ({ data: { inventoryItems: conn([{ id: "I1", tracked: true, variants: { nodes: [{ title: "Default Title", sku: "M1", product: { handle: "mug-1", title: "Mug 1" } }] }, inventoryLevels: conn([{ location: { name: "Main" }, quantities: [{ name: "available", quantity: null }] }]) }]) } }) })
    : /locations\(/.test(q) ? Promise.resolve({ json: async () => ({ data: { locations: conn([{ id: "LS", name: "Main" }]) } }) }) : real.call(s, q, o));
  const sent = [];
  const t = { graphql: async (q, { variables } = {}) => {
    if (/mutation/.test(q)) sent.push(variables);
    const data = /locations\(/.test(q) ? { locations: conn([{ id: "LT", name: "Main" }]) }
      : /productByHandle/.test(q) ? { productByHandle: { variants: conn([{ title: "Default Title", sku: "M1", inventoryItem: { id: "T1", tracked: true } }]) } } : {};
    return { json: async () => ({ data }) };
  } };
  const r = await runEngine({ source: s, target: t, types: ["inventory"], mode: "sync" });
  assert.deepEqual(sent, []);
  assert.equal(r.failed, 1);
});
