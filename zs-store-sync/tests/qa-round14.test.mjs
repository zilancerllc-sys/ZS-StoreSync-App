// Round 14: only a write for an item marks it as begun, and only what a run
// demonstrably made is taken for its own, billed or removed by Undo.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { stub, client, conn, load, opName, product, sourceStore, targetStore, variant } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";
import { SHOP, FROM, crash, ok, storeWithFiles, until } from "./helpers/crash.mjs";

const N = 26; // the images of 25 texts are uploaded together: the last item opens a second batch
const all = (f) => Array.from({ length: N }, (_, i) => f(i + 1));
const OLD = "2024-01-01T00:00:00Z";

// A store where the merchant has items 1 to 25; item 26 is new and shows an image.
function shop(type) {
  const A = storeWithFiles(1), B = storeWithFiles(2);
  const text = (i) => (i === N ? `<img src="https://cdn.shopify.com${A.folder}new.png?v=1">` : "text");
  const gid = (t, i) => `gid://shopify/${t}/${i}`;
  const list = { products: "Product", collections: "Collection", pages: "Page", blogPosts: "Article" };
  const kind = list[type];
  const here = all((i) => ({ id: gid(kind, 800 + i), handle: `h${i}`, title: `T${i}`, createdAt: OLD })).slice(0, -1);
  const made = (x) => { const o = { id: gid(kind, 900 + here.length), handle: x.handle, title: x.title, createdAt: new Date().toISOString() }; here.push(o); return o; };
  const byHandle = (h) => here.find((x) => x.handle === h) || null;
  if (type === "products") {
    const products = here.map((x, i) => ({ ...x, status: "DRAFT", vs: [{ id: `V${i}`, sku: `S${i + 1}`, price: "1.00", title: "Default Title", selectedOptions: [] }] }));
    return {
      here: products, target: targetStore(products, B.common),
      source: sourceStore(all((i) => product({ id: gid(kind, i), handle: `h${i}`, title: `T${i}`, descriptionHtml: text(i), variants: [variant({ id: `v${i}`, sku: `S${i}` })] })), A.common),
    };
  }
  if (type === "collections") {
    return {
      here, source: client({ ...A.common, Collections: { collections: conn(all((i) => ({ id: gid(kind, i), handle: `h${i}`, title: `T${i}`, descriptionHtml: text(i), ruleSet: null, image: null, metafields: conn([]), products: conn([]) }))) } }),
      target: client({ ...B.common, ColByHandle: ({ handle }) => ({ collectionByHandle: byHandle(handle) }), CreateCollection: ({ collection, input }) => ok("collectionCreate", { collection: made(collection || input) }) }),
    };
  }
  if (type === "pages") {
    return {
      here, source: client({ ...A.common, Pages: { pages: conn(all((i) => ({ id: gid(kind, i), handle: `h${i}`, title: `T${i}`, body: text(i), isPublished: true, publishedAt: null, templateSuffix: null, metafields: conn([]) }))) } }),
      target: client({ ...B.common, TargetPages: () => ({ pages: conn(here) }), CreatePage: ({ page }) => ok("pageCreate", { page: made(page) }) }),
    };
  }
  const article = (i) => ({ id: gid(kind, i), handle: `h${i}`, title: `T${i}`, body: text(i), tags: [], isPublished: true, metafields: conn([]) });
  return {
    here, source: client({ ...A.common, ...blogs([["news", all(article)]]) }),
    target: client({ ...B.common, TargetBlogs: { blogs: conn([{ id: gid("Blog", 9), handle: "news" }]) }, TargetArticle: () => ({ blog: { articles: conn(here) } }), CreateArticle: ({ article: a }) => ok("articleCreate", { article: made(a) }) }),
  };
}
const blogs = (list) => ({
  Blogs: { blogs: conn(list.map(([handle], i) => ({ id: `gid://shopify/Blog/${i + 1}`, handle, title: handle, commentPolicy: "CLOSED", metafields: conn([]) }))) },
  BlogArticles: ({ id }) => ({ blog: { articles: conn(list[Number(id.split("/").pop()) - 1][1]) } }),
});

// Undoes the run on that store → the ids it asked Shopify to delete, and the log
async function undo(r, here) {
  const removed = [];
  const at = (id) => here.find((x) => x.id === id);
  stub.admin = async () => ({ admin: { graphql: async (q, o) => {
    const v = o.variables;
    const id = v.id || v.input?.id;
    if (/UndoCreatedAt/.test(q)) return { json: async () => ({ data: { node: at(id) ? { createdAt: at(id).createdAt } : null } }) };
    removed.push(id);
    const root = /(\w+Delete)\(/.exec(q)?.[1];
    return { json: async () => ({ data: { [root]: { userErrors: [] } } }) };
  } } });
  const U = await load("undo.server.js");
  const res = await U.startUndoJob(SHOP, r.job.id);
  if (!res.jobId) return { removed, res };
  const row = () => r.db.tables.migrationJob.find((j) => j.id === res.jobId);
  await until(() => row().status !== "running");
  return { removed, res, log: row().logJson, row: row() };
}

for (const type of ["products", "collections", "pages", "blogPosts"]) {
  test(`${type}: the merchant's own item before an image upload the server dies at isn't taken, billed or undone`, async () => {
    const s = shop(type);
    const theirs = s.here.map((x) => x.id);
    const before = structuredClone(s.here);
    const r = await crash({ types: [type], ...s, op: "TextImagesCreate" });
    assert.equal(r.job.status, "completed", r.log.join("\n"));
    assert.match(r.job.summary, /^1 created · 0 updated · 25 skipped · 0 failed/, r.log.join("\n"));
    assert.deepEqual(r.used, { [type]: 1 });
    assert.deepEqual(r.db.tables.jobCreatedItem.filter((x) => theirs.includes(x.gid)), []);
    assert.deepEqual(s.here.slice(0, -1), before); // not one of them was touched
    const u = await undo(r, s.here);
    assert.deepEqual(u.removed, [s.here.at(-1).id]);
  });
}

test("a blog made after the last post of the blog before: that post isn't taken for this run's", async () => {
  const post = (n) => ({ id: `gid://shopify/Article/${n}`, handle: `h${n}`, title: `T${n}`, body: "x", tags: [], isPublished: true, metafields: conn([]) });
  const made = [{ id: "gid://shopify/Blog/9", handle: "news" }];
  const r = await crash({
    types: ["blogPosts"], op: "CreateBlog", source: client(blogs([["news", [post(1)]], ["tips", [post(2)]]])),
    target: client({
      TargetBlogs: () => ({ blogs: conn(made) }), TargetArticle: ({ id }) => ({ blog: { articles: conn(id.endsWith("/9") ? [{ id: "gid://shopify/Article/801", handle: "h1" }] : []) } }),
      CreateBlog: ({ blog }) => { const b = { id: "gid://shopify/Blog/10", handle: blog.handle }; made.push(b); return ok("blogCreate", { blog: b }); },
      CreateArticle: ok("articleCreate", { article: { id: "gid://shopify/Article/901" } }),
    }),
  });
  assert.match(r.job.summary, /^1 created · 0 updated · 1 skipped · 0 failed/, r.log.join("\n"));
  assert.deepEqual(r.used, { blogPosts: 1 });
});
test("a metaobject definition made after the last entry of the one before: that entry isn't taken", async () => {
  const fd = [{ key: "a", name: "A", type: { name: "single_line_text_field" } }];
  const def = (n) => ({ id: `gid://shopify/MetaobjectDefinition/${n}`, type: `t${n}`, name: `T${n}`, fieldDefinitions: fd });
  const types = new Set(["t1"]);
  const entries = new Set(["t1/h"]);
  const r = await crash({
    types: ["metaobjects"], op: "DefCreate",
    source: client({ Defs: { metaobjectDefinitions: conn([def(1), def(2)]) }, SourceDef: ({ id }) => ({ metaobjectDefinition: def(Number(id.at(-1))) }), Objs: ({ type }) => ({ metaobjects: conn([{ id: `gid://shopify/Metaobject/${type}`, handle: "h", fields: [{ key: "a", value: "v" }] }]) }) }),
    target: client({
      TargetDefByType: ({ type }) => ({ metaobjectDefinitionByType: types.has(type) ? { id: `gid://shopify/MetaobjectDefinition/9${type}`, fieldDefinitions: fd } : null }), TargetDefFields: { metaobjectDefinition: { id: "x", fieldDefinitions: fd } },
      DefCreate: ({ definition }) => { types.add(definition.type); return ok("metaobjectDefinitionCreate", { metaobjectDefinition: { id: "gid://shopify/MetaobjectDefinition/92" } }); },
      TMetaobjectByHandle: ({ handle }) => ({ metaobjectByHandle: entries.has(`${handle.type}/h`) ? { id: `gid://shopify/Metaobject/9${handle.type}` } : null }),
      ObjCreate: ({ metaobject }) => {
        const k = `${metaobject.type}/h`;
        if (entries.has(k)) return { metaobjectCreate: { userErrors: [{ message: "Handle has already been taken" }] } };
        entries.add(k);
        return ok("metaobjectCreate", { metaobject: { id: "gid://shopify/Metaobject/92" } });
      },
    }),
  });
  assert.match(r.job.summary, /^1 created · 0 updated · 1 skipped · 0 failed/, r.log.join("\n"));
  assert.deepEqual(r.used, { metaobjects: 1 });
});

test("a collection made here by the merchant while the server was away isn't taken, one the run made is", async () => {
  const s = () => {
    const here = [];
    const C = { id: "gid://shopify/Collection/1", handle: "c", title: "C", descriptionHtml: "x", ruleSet: null, image: null, metafields: conn([]), products: conn([]) };
    return { here, source: client({ Collections: { collections: conn([C]) } }), target: client({
      ColByHandle: () => ({ collectionByHandle: here[0] || null }),
      CreateCollection: () => { here.push({ id: "gid://shopify/Collection/9", title: "C", createdAt: new Date().toISOString() }); return ok("collectionCreate", { collection: here[0] }); },
    }) };
  };
  for (const [theirs, created] of [[null, 1], [{ title: "Another", createdAt: new Date().toISOString() }, 0], [{ title: "C", createdAt: OLD }, 0]]) {
    const x = s();
    const r = await crash({ types: ["collections"], ...x, op: "CreateCollection", lost: !!theirs, between: () => theirs && x.here.push({ id: "gid://shopify/Collection/5", ...theirs }) });
    assert.equal(r.db.tables.jobCreatedItem.length, created, r.log.join("\n"));
    assert.equal(r.used.collections || 0, created);
  }
});

test("Undo keeps what is older than the run, and what Shopify gives no date for just now", async () => {
  const began = new Date(Date.now() - 3600e3);
  const row = (n, date) => ({ id: `gid://shopify/Page/${n}`, createdAt: date });
  const here = [row(1, OLD), row(2, new Date(began.getTime() + 1000).toISOString()), row(3, "down"), { id: "gid://shopify/Order/4", createdAt: OLD, tags: ["zss-order-77"] }];
  const db = (stub.db = memoryDb({
    migrationJob: { rows: [{ id: "J", shop: SHOP, sourceShop: FROM, mode: "migrate", status: "completed", createdAt: began }] }, mediaLink: {}, productLink: {},
    jobCreatedItem: { rows: here.map((x, i) => ({ id: `i${i}`, jobId: "J", shop: SHOP, gid: x.id, createdAt: new Date(began.getTime() + 2000 + i) })) },
  }));
  const removed = [];
  stub.admin = async () => ({ admin: { graphql: async (q, { variables: v }) => {
    const id = v.id || v.orderId;
    const x = here.find((y) => y.id === id);
    if (/UndoCreatedAt/.test(q)) {
      if (x.createdAt === "down") throw new Error("bad gateway");
      return { json: async () => ({ data: { node: x } }) };
    }
    removed.push(id);
    return { json: async () => ({ data: { [/(\w+Delete)\(/.exec(q)[1]]: { userErrors: [] } } }) };
  } } });
  const U = await load("undo.server.js");
  await U.startUndoJob(SHOP, "J");
  await until(() => db.tables.migrationJob[1]?.status !== "running");
  assert.deepEqual(removed.sort(), ["gid://shopify/Order/4", "gid://shopify/Page/2"]);
  const log = db.tables.migrationJob[1].logJson;
  assert.match(log, /Kept Page 1 — it was on this store before this run began/);
  assert.match(log, /Kept Page 3 — Shopify didn't say when it was created/);
  // the one that isn't the run's is not offered again, the other one is
  assert.deepEqual(db.tables.jobCreatedItem.map((x) => x.gid), ["gid://shopify/Page/3"]);
});

test("every mutation a copy sends is known as an item's own write or as a shared one", async () => {
  const { ITEM_WRITES, SHARED_WRITES } = await load("lib/item-writes.js");
  const known = new Set([...SHARED_WRITES, ...Object.values(ITEM_WRITES).flatMap((x) => [...x.makes, ...x.writes])]);
  const root = new URL("../app/", import.meta.url);
  const used = ["migrator.server.js", "migrator-more.server.js", "media-transfer.server.js", "lib/text-images.js"].flatMap((f) =>
    [...fs.readFileSync(new URL(f, root), "utf8").matchAll(/`(?:#graphql)?\s*mutation\s+(\w+)/g)].map((m) => m[1]));
  assert.ok(used.length > 80, `${used.length}`);
  assert.deepEqual(used.filter((x) => !known.has(x)), []);
  assert.deepEqual([...known].filter((x) => !used.includes(x)), []);
});
