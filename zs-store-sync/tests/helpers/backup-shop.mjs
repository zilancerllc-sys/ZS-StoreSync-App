// A small Shopify store for the product backup: it holds products, answers the
// queries of store-backup.server.js, makes bulk files, and applies productSet
// the way Shopify does (lists replaced, null clears, left out = unchanged).
import { conn, opName } from "./engine-harness.mjs";

const gid = (type, n) => `gid://shopify/${type}/${n}`;
export const CDN = "https://cdn.shopify.com/s/files/1/9/files/";

export function fullProduct(n, o = {}) {
  const vid = (k) => n * 10 + k;
  const variant = (k, size) => ({
    id: gid("ProductVariant", vid(k)), title: size, position: k, sku: `S-${n}-${k}`, barcode: `90${vid(k)}`,
    barcodes: [{ value: `90${vid(k)}`, type: null }, ...(k === 1 ? [{ value: `EXTRA-${n}`, type: null }] : [])],
    price: `${10 + k}.50`, compareAtPrice: k === 1 ? "20.00" : null, taxable: k === 1, inventoryPolicy: k === 1 ? "CONTINUE" : "DENY",
    selectedOptions: [{ name: "Size", value: size }], image: k === 1 ? `${CDN}p${n}-a.jpg` : null,
    inventoryItem: { tracked: true, requiresShipping: true, countryCodeOfOrigin: "BD", harmonizedSystemCode: "610910", unitCost: { amount: "4.20" }, measurement: { weight: { value: 1.5, unit: "KILOGRAMS" } } },
    metafields: [{ namespace: "custom", key: "fit", type: "single_line_text_field", value: size }],
    stock: { [gid("Location", 1)]: 5 * k, [gid("Location", 2)]: k },
  });
  return {
    id: gid("Product", n), handle: `item-${n}`, title: `Item ${n}`, descriptionHtml: `<p>Text ${n}</p>`, vendor: "Acme", productType: "Shirt", tags: ["a", "b"],
    status: "ACTIVE", templateSuffix: "special", isGiftCard: false, giftCardTemplateSuffix: null, requiresSellingPlan: false,
    seo: { title: `SEO ${n}`, description: "d" }, category: { id: "gid://shopify/TaxonomyCategory/aa-1" }, options: [{ name: "Size", position: 1, values: ["S", "M"] }],
    variants: [variant(1, "S"), variant(2, "M")],
    media: [{ id: gid("MediaImage", n * 10), mediaContentType: "IMAGE", alt: "front", url: `${CDN}p${n}-a.jpg` }, { id: gid("MediaImage", n * 10 + 1), mediaContentType: "IMAGE", alt: "back", url: `${CDN}p${n}-b.jpg` }],
    metafields: [{ namespace: "custom", key: "care", type: "single_line_text_field", value: "Hand wash" }],
    collections: [gid("Collection", 1)], publications: [gid("Publication", 1)], createdAt: "2026-01-01T00:00:00Z", ...o,
  };
}

// what a merchant sees of a product, without ids: for comparing before and after
export const visible = (p) => p && {
  ...structuredClone(p), id: 0, createdAt: 0,
  media: p.media.map((m) => [m.mediaContentType, m.alt, m.url.split("/").pop()]),
  variants: p.variants.map((v) => ({ ...structuredClone(v), id: 0, image: v.image?.split("/").pop() || null })),
};

export function backupShop(products, over = {}) {
  let seq = over.seq || 1000000;
  const w = {
    products, collections: [{ id: gid("Collection", 1), handle: "all-shirts", title: "All shirts" }], sets: [], log: [], hooks: {},
    bulk: null, // (kind, lines) → { status, lines, url, objectCount, fileSize } changes
    files: new Map(), ops: new Map(),
  };
  const byId = (id) => w.products.find((p) => p.id === id);
  const mfs = (list) => conn(list.map((m, i) => ({ id: gid("Metafield", i), ...m })));
  const liveV = (v) => ({ ...v, image: v.image ? { url: v.image } : null, barcodes: conn(v.barcodes), metafields: mfs(v.metafields) });
  const live = (p) => p && ({
    ...p, variants: conn(p.variants.map(liveV)), media: conn(p.media.map((m) => ({ ...m, image: { url: m.url } }))), metafields: mfs(p.metafields),
    collections: conn(w.collections.filter((c) => p.collections.includes(c.id))), resourcePublications: conn(p.publications.map((id) => ({ publication: { id } }))),
  });
  const lines = {
    collections: () => w.collections.flatMap((c) => [c, ...w.products.filter((p) => p.collections.includes(c.id)).map((p) => ({ id: p.id, __parentId: c.id }))].map((x) => (x.handle ? { ...x, productsCount: { count: w.products.filter((p) => p.collections.includes(x.id)).length } } : x))),
    barcodes: () => w.products.flatMap((p) => p.variants.flatMap((v) => [{ id: v.id }, ...v.barcodes.map((b) => ({ ...b, __parentId: v.id }))])),
    stock: () => w.products.flatMap((p) => p.variants.flatMap((v) => {
      const id = v.id.replace("ProductVariant", "InventoryItem");
      return [{ id, tracked: v.inventoryItem.tracked, variant: { id: v.id, product: { id: p.id } } }, ...Object.entries(v.stock).map(([loc, q]) => ({ location: { id: loc }, quantities: [{ name: "available", quantity: q }], __parentId: id }))];
    })),
    products: () => w.products.flatMap((p) => {
      const { variants, media, metafields, collections, publications, ...top } = p;
      void collections;
      return [{ ...top, pub0: publications.includes(gid("Publication", 1)), pub1: publications.includes(gid("Publication", 2)) },
        ...variants.flatMap((v) => { const { metafields: m, barcodes, stock, ...r } = v; void barcodes; void stock; return [{ ...r, image: v.image ? { url: v.image } : null, __parentId: p.id }, ...m.map((x, i) => ({ id: gid("Metafield", `${v.id}${i}`), ...x, __parentId: v.id }))]; }),
        ...media.map((m) => ({ id: m.id, mediaContentType: m.mediaContentType, alt: m.alt, image: { url: m.url }, __parentId: p.id })),
        ...metafields.map((x, i) => ({ id: gid("Metafield", `${p.id}${i}`), ...x, __parentId: p.id }))];
    }),
  };
  const set = ({ input, identifier }) => {
    w.sets.push({ input, identifier });
    const taken = w.products.find((p) => p.handle === input.handle);
    if (taken && taken.id !== identifier?.id) return { product: null, userErrors: [{ field: ["input", "handle"], message: "Handle has already been taken", code: "HANDLE_NOT_UNIQUE" }] };
    let p = identifier?.id && byId(identifier.id);
    if (!p) w.products.push((p = { ...fullProduct(0), id: gid("Product", ++seq), createdAt: new Date().toISOString(), templateSuffix: null, category: null, variants: [], media: [], metafields: [], collections: [], publications: [] }));
    const old = new Map(p.variants.map((v) => [v.id, v]));
    const files = new Map();
    for (const k of ["title", "handle", "descriptionHtml", "vendor", "productType", "tags", "status", "templateSuffix", "requiresSellingPlan"]) if (input[k] !== undefined) p[k] = input[k];
    if (input.seo) p.seo = { title: input.seo.title || null, description: input.seo.description || null };
    if (input.category !== undefined) p.category = input.category ? { id: input.category } : null;
    if (input.productOptions) p.options = input.productOptions.map((o) => ({ name: o.name, position: o.position, values: o.values.map((v) => v.name) }));
    if (input.metafields) p.metafields = structuredClone(input.metafields);
    if (input.collections) p.collections = input.collections;
    if (input.files) p.media = input.files.map((f) => {
      const m = f.id ? { ...p.media.find((x) => x.id === f.id), alt: f.alt } : { id: gid("MediaImage", ++seq), mediaContentType: "IMAGE", alt: f.alt, url: CDN + f.filename };
      files.set(JSON.stringify(f), m.url);
      return m;
    });
    p.variants = input.variants.map((v, i) => {
      const was = v.id ? old.get(v.id) : null;
      const ii = v.inventoryItem || {};
      const x = was || { id: gid("ProductVariant", ++seq), barcodes: [], image: null, metafields: [], stock: {}, inventoryItem: { tracked: false, requiresShipping: true, countryCodeOfOrigin: null, harmonizedSystemCode: null, unitCost: null, measurement: { weight: { value: 0, unit: "KILOGRAMS" } } } };
      const item = { ...x.inventoryItem };
      for (const k of ["tracked", "requiresShipping", "countryCodeOfOrigin", "harmonizedSystemCode", "measurement"]) if (ii[k] !== undefined) item[k] = ii[k];
      if (ii.cost !== undefined) item.unitCost = ii.cost == null ? null : { amount: String(ii.cost) };
      const bcs = v.barcodes ? v.barcodes.map((b) => ({ value: b.value, type: b.type || null })) : x.barcodes;
      return {
        ...x, title: v.optionValues.map((o) => o.name).join(" / "), position: v.position ?? i + 1, sku: v.sku, price: v.price, compareAtPrice: v.compareAtPrice,
        taxable: v.taxable ?? x.taxable, inventoryPolicy: v.inventoryPolicy ?? x.inventoryPolicy, selectedOptions: v.optionValues.map((o) => ({ name: o.optionName, value: o.name })),
        barcodes: bcs, barcode: bcs[0]?.value || null, metafields: v.metafields ? structuredClone(v.metafields) : x.metafields, inventoryItem: item,
        image: v.file ? files.get(JSON.stringify(v.file)) : x.image,
        stock: v.inventoryQuantities ? Object.fromEntries(v.inventoryQuantities.map((q) => [q.locationId, q.quantity])) : x.stock,
      };
    });
    return { product: { id: p.id }, userErrors: [] };
  };
  const H = {
    BackupShop: () => ({ shop: { email: "jo@example.com", name: "S" }, publications: conn([{ id: gid("Publication", 1) }, { id: gid("Publication", 2) }]) }),
    BackupCounts: () => ({ productsCount: { count: w.products.length }, collectionsCount: { count: w.collections.length } }),
    BackupAny: () => ({ products: conn(w.products.slice(0, 1)) }),
    BackupCollectionList: () => ({ collections: conn(w.collections.map((c) => ({ ...c, productsCount: { count: w.products.filter((p) => p.collections.includes(c.id)).length } }))) }),
    BackupCollectionProducts: ({ id }) => ({ collection: w.collections.some((c) => c.id === id) ? { products: conn(w.products.filter((p) => p.collections.includes(id)).map((p) => ({ id: p.id }))) } : null }),
    BackupStillThere: ({ ids }) => ({ nodes: ids.map((id) => (byId(id) ? { id } : null)) }),
    BackupLocations: () => ({ locations: conn([{ id: gid("Location", 1), isActive: true }, { id: gid("Location", 2), isActive: true }]) }),
    BackupCollections: () => ({ collections: conn(w.collections) }),
    BackupLiveProduct: ({ id }) => ({ product: live(byId(id)) || null }),
    BackupByHandle: ({ handle }) => { const p = w.products.find((x) => x.handle === handle); return { productByIdentifier: p ? { id: p.id, title: p.title, createdAt: p.createdAt } : null }; },
    BackupRestoreSet: (v) => ({ productSet: set(v) }),
    BackupRestorePublish: ({ id, input }) => { const p = byId(id); p.publications = [...new Set([...p.publications, ...input.map((i) => i.publicationId)])].sort(); return { publishablePublish: { userErrors: [] } }; },
    BackupBulkRun: ({ query }) => {
      const kind = /^\s*\{\s*collections/.test(query) ? "collections" : /productVariants \{/.test(query) ? "barcodes" : /inventoryItems/.test(query) ? "stock" : "products";
      const all = lines[kind]();
      const id = gid("BulkOperation", ++seq);
      const text = (l) => l.map((x) => `${JSON.stringify(x)}\n`).join("");
      const r = { status: "COMPLETED", objectCount: String(all.length), fileSize: String(Buffer.byteLength(text(all))), ...w.bulk?.(kind, all) };
      const send = r.lines || all;
      const url = r.url === null || !send.length ? null : `https://bulk.example/${seq}.jsonl`;
      if (url) w.files.set(url, r.text ?? text(send));
      w.ops.set(id, { id, status: r.status, errorCode: r.errorCode || null, objectCount: r.objectCount, fileSize: r.fileSize, url });
      return { bulkOperationRunQuery: { bulkOperation: { id, status: "CREATED" }, userErrors: [] } };
    },
    BackupBulkStatus: ({ id }) => ({ node: w.ops.get(id) }),
  };
  w.graphql = async (query, { variables = {} } = {}) => {
    const op = opName(query);
    w.log.push(op);
    const hooked = await w.hooks[op]?.(variables);
    const data = hooked ?? H[op]?.(variables) ?? {};
    await w.hooks[`after:${op}`]?.(variables, data);
    return { json: async () => ({ data }) };
  };
  // bulk files and image files
  w.fetch = async (u) => {
    const url = String(u);
    if (w.files.has(url)) return new Response(w.files.get(url));
    if (url.startsWith(CDN)) { const b = Buffer.from(`image ${url.split("/").pop()}`); return new Response(b, { headers: { "content-type": "image/jpeg", "content-length": String(b.length) } }); }
    return new Response("", { status: 404 });
  };
  return w;
}
