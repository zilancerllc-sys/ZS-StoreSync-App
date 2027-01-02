// Runs the app's real server modules in tests: extensionless imports are
// resolved, and the database, the Shopify library and mail are swapped for
// what a test puts in `stub`. Import this file before loading an app module.
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild"; // comes with vite; reads the JSX of a route

const APP = new URL("../../app/", import.meta.url).href;
export const load = (path) => import(APP + path);

export const stub = (globalThis.__engineStub ??= { db: {}, admin: null, webhook: null });

// the engine paces itself with sleeps; tests don't wait for them
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms > 60000 ? ms : 0, ...args);

// no mail, no storage, no outside service from a test
for (const k of Object.keys(process.env)) if (/^(R2_|RESEND|SMTP|MAIL_)/.test(k)) delete process.env[k];

const SOURCES = {
  db: "export default new Proxy({}, { get: (_, k) => globalThis.__engineStub.db[k] });",
  shopify:
    "const s = globalThis.__engineStub; export const unauthenticated = { admin: (shop) => s.admin(shop) };" +
    "export const authenticate = { webhook: (r) => s.webhook(r), admin: (r) => s.authAdmin(r) }; export const sessionStorage = {}; export default {};",
};
registerHooks({
  resolve(spec, ctx, next) {
    if (/\/db\.server(\.js)?$/.test(spec)) return { url: "stub:db", shortCircuit: true };
    if (/\/shopify\.server(\.js)?$/.test(spec)) return { url: "stub:shopify", shortCircuit: true };
    if (/^\.\.?\//.test(spec) && !/\.(js|jsx|mjs|json)$/.test(spec) && ctx.parentURL?.startsWith("file:")) {
      for (const ext of [".js", ".jsx", "/index.js"]) {
        const u = new URL(spec + ext, ctx.parentURL);
        if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
      }
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith("stub:")) return { format: "module", source: SOURCES[url.slice(5)], shortCircuit: true };
    if (url.startsWith("file:") && url.endsWith(".jsx")) {
      const { code } = transformSync(readFileSync(fileURLToPath(url), "utf8"), { loader: "jsx", jsx: "automatic" });
      return { format: "module", source: code, shortCircuit: true };
    }
    return next(url, ctx);
  },
});

export const opName = (q) => /(?:query|mutation)\s+(\w+)/.exec(q)?.[1];
export const conn = (list) => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  edges: list.map((node) => ({ node })),
  nodes: list,
});
// An admin client answering by operation name; unknown operations get {}.
export function client(handlers, log = []) {
  return {
    log,
    sent: (name) => log.filter(([op]) => op === name).map(([, v]) => v),
    async graphql(query, { variables = {} } = {}) {
      const op = opName(query);
      log.push([op, variables]);
      const h = handlers[op];
      const data = typeof h === "function" ? await h(variables, query) : h;
      return { json: async () => ({ data: data ?? {} }) };
    },
  };
}
export const variant = (o) => ({
  sku: "", title: "Default Title", price: "10.00", compareAtPrice: null, barcode: null, taxable: true,
  inventoryPolicy: "DENY", inventoryItem: { tracked: true, requiresShipping: true },
  selectedOptions: [{ name: "Title", value: "Default Title" }], media: conn([]), metafields: conn([]), ...o,
});
export const product = (o) => ({
  vendor: "", productType: "", tags: [], status: "ACTIVE", descriptionHtml: "", publishedAt: null,
  options: [{ name: "Title", values: ["Default Title"] }], media: conn([]), metafields: conn([]), ...o,
  variants: conn(o.variants),
});

// A source store holding `list`.
export const sourceStore = (list, over = {}) =>
  client({
    Products: () => ({ products: conn(list) }),
    SourceBySku: ({ q }) => ({
      productVariants: conn(
        list.flatMap((p) => p.variants.nodes.filter((v) => v.sku && q.includes(`"${v.sku}"`)).map((v) => ({ sku: v.sku, product: { id: p.id } }))),
      ),
    }),
    ByHandle: ({ handle }) => ({ productByHandle: list.find((p) => p.handle === handle) || null }),
    ProductById: ({ id }) => ({ product: list.find((p) => p.id === id) || null }),
    ...over,
  });

// The app's notes of which product is whose copy (ProductLink), in memory.
// other(targetGid): the other source store it is the copy of.
export function productLinks(rows = [], other = () => null) {
  return {
    rows,
    get: async (sourceGid) => rows.find((r) => r.sourceGid === sourceGid) || null,
    sourceOf: async (targetGid) => rows.findLast((r) => r.targetGid === targetGid)?.sourceGid || null,
    otherStore: async (targetGid) => other(targetGid),
    remove: async (sourceGid) => { const i = rows.findIndex((x) => x.sourceGid === sourceGid); if (i >= 0) rows.splice(i, 1); },
    save: async (sourceGid, targetGid, o = {}) => {
      const r = rows.find((x) => x.sourceGid === sourceGid);
      if (r) Object.assign(r, { targetGid, ...o });
      else rows.push({ sourceGid, targetGid, unfinished: false, ...o });
    },
  };
}

// A small target store that really keeps what it is told. products:
// [{ id, handle, title, status, options?, vs: [{ id, sku, price, title, selectedOptions }] }]
export function targetStore(products, over = {}) {
  let n = 900;
  const byId = (id) => products.find((p) => p.id === id);
  const brief = (p) => p && { id: p.id, handle: p.handle, title: p.title, status: p.status, createdAt: p.createdAt || "2020-01-01T00:00:00Z", variants: conn(p.vs) };
  const c = client({
    BySku: ({ q }) => ({
      productVariants: conn(
        products.flatMap((p) => p.vs.filter((v) => v.sku && q.includes(`"${v.sku}"`)).map((v) => ({ sku: v.sku, product: brief(p) }))),
      ),
    }),
    ByHandle: ({ handle }) => ({ productByHandle: brief(products.find((p) => p.handle === handle)) || null }),
    ProductById: ({ id }) => ({ product: brief(byId(id)) || null }),
    TargetVariants: ({ id }) => {
      const p = byId(id);
      return {
        product: p && {
          id, vendor: p.vendor, productType: p.productType,
          hasOnlyDefaultVariant: p.vs.length === 1 && !p.options,
          options: p.options || [{ name: "Title", values: ["Default Title"] }],
          variants: conn(p.vs),
        },
      };
    },
    CreateProduct: ({ product: p }) => {
      if (products.some((x) => x.handle === p.handle)) {
        return { productCreate: { userErrors: [{ field: ["handle"], message: `Handle '${p.handle}' already in use.` }] } };
      }
      const x = {
        id: `gid://shopify/Product/${++n}`, handle: p.handle, title: p.title, status: p.status, createdAt: new Date().toISOString(),
        vs: [{ id: `V${n}`, price: "0.00", sku: "", title: "Default Title", selectedOptions: [] }],
      };
      products.push(x);
      return { productCreate: { product: { id: x.id, handle: x.handle, variants: conn(x.vs), media: conn([]) }, userErrors: [] } };
    },
    UpdateProduct: ({ product: p }) => {
      if (p.handle && products.some((x) => x.handle === p.handle && x.id !== p.id)) {
        return { productUpdate: { userErrors: [{ field: ["handle"], message: `Handle '${p.handle}' already in use.` }] } };
      }
      Object.assign(byId(p.id), p);
      return { productUpdate: { product: { id: p.id }, userErrors: [] } };
    },
    VariantsBulkUpdate: ({ productId, variants }) => {
      for (const v of variants) {
        const t = byId(productId).vs.find((x) => x.id === v.id);
        if (v.price) t.price = v.price;
        if (v.inventoryItem?.sku) t.sku = v.inventoryItem.sku;
      }
      return { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } };
    },
    VariantsBulkCreate: ({ productId, variants, strategy }) => {
      const p = byId(productId);
      if (strategy === "REMOVE_STANDALONE_VARIANT") p.vs = [];
      for (const v of variants) {
        p.vs.push({
          id: `V${++n}`, sku: v.inventoryItem?.sku || "", price: v.price, title: v.optionValues.map((o) => o.name).join(" / "),
          selectedOptions: v.optionValues.map((o) => ({ name: o.optionName, value: o.name })),
        });
      }
      return { productVariantsBulkCreate: { productVariants: [], userErrors: [] } };
    },
    ...over,
  });
  c.products = products;
  c.show = () => products.map((p) => `${p.handle}|${p.title}|${p.vs.map((v) => `${v.sku || "-"}=${v.price}`).join(",")}`);
  return c;
}

export async function runEngine(opts) {
  const { runMigration } = await load("migrator.server.js");
  const logs = [];
  const r = await runMigration({ types: ["products"], mode: "sync", onLog: (m) => logs.push(m), ...opts });
  return { ...r, logs };
}
