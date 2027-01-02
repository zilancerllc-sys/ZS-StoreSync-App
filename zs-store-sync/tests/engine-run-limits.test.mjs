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

// ── shipping and B2B ────────────────────────────────────────────────────────
function shipping({ here, mode = "sync", update = {} }) {
  const profile = { id: "SP", name: "Heavy", default: false };
  const store = (id, extra = {}) => client({
    MoreShopFeatures: { shop: { currencyCode: "USD", features: {} } }, MoreShopCurrency: { shop: { currencyCode: "USD" } },
    MoreLocations: { locations: conn([{ id: `${id}-loc`, name: "Main", isActive: true }]) },
    MoreProfiles: { deliveryProfiles: conn([profile]) }, MoreTargetProfiles: { deliveryProfiles: conn([{ ...profile, id: "TP" }]) },
    MoreProfile: { deliveryProfile: { id: "x", name: "Heavy", default: false, profileLocationGroups: [] } },
    ...extra,
  });
  const source = store("S", { MoreProfileItems: { deliveryProfile: { profileItems: conn([{ product: { id: "p", handle: "anvil" }, variants: conn([{ title: "Default Title", sku: "ANV" }]) }]) } } });
  const target = store("T", { ...here, MoreProfileUpdate: update });
  target.graphql = ((real) => (q, o) => (/productByIdentifier|productByHandle/.test(q)
    ? Promise.resolve({ json: async () => ({ data: { productByHandle: here.product ? { id: "TPr", variants: conn([here.product]) } : null } }) })
    : real.call(target, q, o)))(target.graphql);
  return { target, go: () => runEngine({ source, target, types: ["shipping"], mode }) };
}
const anvil = { id: "TV", title: "Default Title", sku: "ANV" };
test("shipping: a sync links the products of an existing profile, Migrate leaves them alone", async () => {
  let s = shipping({ here: { product: anvil } });
  await s.go();
  assert.deepEqual(s.target.sent("MoreProfileUpdate").map((v) => v.profile.variantsToAssociate), [["TV"]]);
  s = shipping({ here: { product: anvil }, mode: "migrate" });
  await s.go();
  assert.equal(s.target.sent("MoreProfileUpdate").length, 0);
});
test("shipping: a refused link is said", async () => {
  const s = shipping({ here: { product: anvil }, update: { deliveryProfileUpdate: { userErrors: [{ field: null, message: "Profile is locked" }] } } });
  const r = await s.go();
  assert.ok(r.logs.some((l) => /Profile is locked/.test(l)), r.logs.join("\n"));
});
test("shipping: another product of this store with the same SKU isn't moved", async () => {
  const s = shipping({ here: { product: { id: "TV2", title: "Large", sku: "OTHER" }, TVariantBySku: { productVariants: conn([{ id: "OWN", sku: "ANV" }]) } } });
  await s.go();
  assert.equal(s.target.sent("MoreProfileUpdate").length, 0);
});
test("shipping: a SKU is found behind more than ten similar ones", async () => {
  const all = [...Array.from({ length: 300 }, (_, i) => ({ id: `Z${i}`, sku: `ANV-${i}` })), { id: "TV", sku: "ANV" }];
  const s = shipping({ here: { product: null, TVariantBySku: ({ cursor }, query) => {
    const n = Number(/productVariants\(first: (\d+)/.exec(query)[1]);
    const a = Number(cursor || 0);
    return { productVariants: { nodes: all.slice(a, a + n), pageInfo: { hasNextPage: a + n < all.length, endCursor: String(a + n) } } };
  } } });
  await s.go();
  assert.deepEqual(s.target.sent("MoreProfileUpdate").map((v) => v.profile.variantsToAssociate), [["TV"]]);
});

test("B2B: a contact is linked to the customer with exactly that email", async () => {
  const contact = { customer: { defaultEmailAddress: { emailAddress: "jo@acme.com" } }, roleAssignments: conn([]) };
  const any = (answers) => {
    const log = [];
    return { log, graphql: async (q, { variables } = {}) => {
      log.push([q, variables]);
      const hit = answers.find(([re]) => re.test(q));
      return { json: async () => ({ data: hit ? hit[1] : {} }) };
    } };
  };
  const company = { id: "C1", name: "Acme", externalId: null };
  const source = any([
    [/companies\(/, { companies: conn([company]) }],
    [/contacts\(/, { company: { ...company, locations: conn([]), contacts: conn([contact]) } }],
    [/company\(/, { company: { ...company, metafields: conn([]), locations: conn([]) } }],
  ]);
  const target = any([
    [/companyCreate/, { companyCreate: { company: { id: "TC" }, userErrors: [] } }],
    [/companyAssignCustomerAsContact/, { companyAssignCustomerAsContact: { companyContact: { id: "CC" }, userErrors: [] } }],
    [/customerByIdentifier/, { customerByIdentifier: null }],
    [/customers\(/, { customers: conn([{ id: "gid://shopify/Customer/similar" }]) }],
    [/companies\(/, { companies: conn([]) }],
  ]);
  const r = await runEngine({ source, target, types: ["b2b"], mode: "migrate" });
  assert.equal(r.created, 1, r.logs.join("\n"));
  assert.ok(!target.log.some(([q]) => /companyAssignCustomerAsContact/.test(q)));
  assert.ok(r.logs.some((l) => /1 contact\(s\) not linked/.test(l)), r.logs.join("\n"));
});
