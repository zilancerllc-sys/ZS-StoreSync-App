// QA 2027-01-02: readable access errors, memory on large stores, daily variant
// limit, customers without contact details, customer deletion requests.
import test from "node:test";
import assert from "node:assert/strict";
import { client, conn, load, product, runEngine, sourceStore, stub, targetStore, variant } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const SHOP = "own.myshopify.com";
const SRC = "src.myshopify.com";
const bare500 = () => new Response(undefined, { status: 500, statusText: "Internal Server Error" });

// ── a store that can't be opened ─────────────────────────────────────────────
test("a thrown Response becomes a reason a merchant can read, and is tried again", async () => {
  const { readableAccess } = await load("lib/store-access.js");
  const { classifyGqlError } = await load("lib/gql-errors.js");
  const err = await readableAccess(async () => { throw bare500(); })(SRC).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.match(String(err?.message || err), /no access to src\.myshopify\.com/);
  assert.doesNotMatch(err.message, /object Response|undefined/);
  assert.equal(classifyGqlError(err), "transient");
});
test("a refused token keeps the library's error class, which the uninstall check reads", async () => {
  const { storeAccessError } = await load("lib/store-access.js");
  class InvalidJwtError extends Error {}
  class SessionNotFoundError extends Error {}
  for (const E of [InvalidJwtError, SessionNotFoundError]) {
    const e = storeAccessError(new E("Could not find a session"), SRC);
    assert.ok(e instanceof E);
    assert.match(e.message, /Open the app on src\.myshopify\.com once/);
  }
  const other = new Error("socket hang up");
  assert.equal(storeAccessError(other, SRC).message, "socket hang up");
});
test("every admin client of the app goes through it", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../app/shopify.server.js", import.meta.url), "utf8");
  assert.match(src, /admin: readableAccess\(/);
  assert.doesNotMatch(src, /export const unauthenticated = shopify\.unauthenticated;/);
});
test("preview: a store that can't be opened is an answer on the page, not an error page", async () => {
  const { action } = await load("routes/app.preview.jsx");
  stub.db = memoryDb({
    session: { rows: [{ id: "s", shop: SRC, isOnline: false, accessToken: "x" }] },
    storeConnection: { rows: [{ id: "c", ownerShop: SHOP, sourceShop: SRC, codeVerified: true, authorized: true }] },
    subscription: {}, migrationJob: {},
  });
  stub.authAdmin = async () => ({ session: { shop: SHOP }, admin: client({}) });
  stub.admin = async () => { throw bare500(); };
  const body = new URLSearchParams({ sourceShop: SRC, types: "products" });
  const r = await action({ request: new Request("https://x/app/preview", { method: "POST", body }) });
  assert.equal(r.ok, false);
  assert.match(r.error, /Couldn't read both stores/);
});

// ── memory ───────────────────────────────────────────────────────────────────
test("restoring a run reads one backup at a time, never all of them together", async () => {
  const { encodeSnapshot } = await load("lib/backup-core.js");
  const B = await load("backup.server.js");
  const snap = { title: "Old", handle: "a", body: "old", isPublished: true, templateSuffix: null, metafields: [] };
  const db = memoryDb({
    migrationJob: { rows: [{ id: "run", shop: SHOP, sourceShop: SRC, status: "completed" }] },
    syncBackup: { rows: ["a", "b"].map((h, i) => ({ id: h, jobId: "run", shop: SHOP, kind: "page", gid: `gid://shopify/Page/${i + 1}`, label: h, createdAt: new Date(i), restoredAt: null, data: encodeSnapshot({ ...snap, handle: h }) })) },
    productLink: {},
  });
  const asked = [];
  const many = db.syncBackup.findMany;
  db.syncBackup.findMany = async (a) => { asked.push(a); return many(a); };
  const page = { pageUpdate: { page: { id: "x" }, userErrors: [] } };
  const sent = [];
  stub.db = db;
  stub.admin = async () => ({ admin: { graphql: async (q, o) => { if (/pageUpdate/.test(q)) sent.push(o.variables); return { json: async () => ({ data: page }) }; } } });
  const { jobId } = await B.startRestoreJob(SHOP, "run");
  const job = () => db.tables.migrationJob.find((j) => j.id === jobId);
  for (const end = Date.now() + 10000; job().status === "running" && Date.now() < end; ) await new Promise((f) => setTimeout(f, 0));
  assert.equal(job().status, "completed", job().logJson);
  assert.equal(sent.length, 2);
  for (const a of asked) assert.ok(a.select && !a.select.data, "a list of backups was read with its snapshots");
});
test("a log of 200,000 lines is not turned into JSON as a whole", async () => {
  const { safeLogsJson } = await load("jobs.server.js");
  let turned = 0;
  const lines = Array.from({ length: 200000 }, (_, i) => ({ toJSON() { turned++; return `line ${i}`; } }));
  const out = JSON.parse(safeLogsJson(lines));
  assert.ok(turned < 50000, `${turned} lines were written`);
  assert.equal(out.at(-1), "line 199999");
  assert.match(String(out[0]), /trimmed|earlier|…/i);
});
test("stock of a very large store: what is kept of each item is small", async () => {
  // 20,000 items read as Shopify sends them, each with unique filler text
  const N = 20000;
  const filler = "x".repeat(2000);
  let served = 0;
  const source = client({
    Locations: { locations: conn([{ id: "L1", name: "Shop" }]) },
    SourceInventory: () => {
      const edges = Array.from({ length: 1000 }, () => {
        const i = served++;
        return { node: { id: `I${i}`, tracked: false, filler: filler + i + Math.random(), variants: { nodes: [{ title: "T", sku: `S${i}`, product: { handle: `h${i % 50}`, title: "P" } }] }, inventoryLevels: { pageInfo: { hasNextPage: false }, edges: [] } } };
      });
      return { inventoryItems: { edges, pageInfo: { hasNextPage: served < N, endCursor: String(served) } } };
    },
  });
  const held = [];
  const push = Array.prototype.push;
  Array.prototype.push = function (...a) { for (const x of a) if (x && typeof x === "object" && "tracked" in x) held.push("filler" in x); return push.apply(this, a); };
  try {
    await runEngine({ source, target: client({ Locations: { locations: conn([{ id: "T1", name: "Shop" }]) } }), types: ["inventory"], mode: "sync" });
  } finally {
    Array.prototype.push = push;
  }
  assert.equal(held.length, N);
  assert.ok(held.every((h) => !h), "whole items were kept");
});
test("stock: more than 20 locations, and a product whose items are far apart", async () => {
  const item = (id, sku, qty, more) => ({
    id, tracked: true, variants: { nodes: [{ title: sku, sku, product: { handle: sku === "C" ? "two" : "one", title: "One" } }] },
    inventoryLevels: { pageInfo: { hasNextPage: !!more, endCursor: "x" }, edges: [{ node: { location: { name: "Shop" }, quantities: [{ name: "available", quantity: qty }] } }] },
  });
  const source = client({
    Locations: { locations: conn([{ id: "L1", name: "Shop" }, { id: "L2", name: "Depot" }]) },
    SourceInventory: { inventoryItems: conn([item("I1", "A", 3, true), item("I3", "C", 7), item("I2", "B", 5)]) },
    SourceMoreLevels: { inventoryItem: { inventoryLevels: conn([{ location: { name: "Depot" }, quantities: [{ name: "available", quantity: 9 }] }]) } },
  });
  const target = client({
    Locations: { locations: conn([{ id: "T1", name: "Shop" }, { id: "T2", name: "Depot" }]) },
    TargetVariantStock: ({ handle }) => ({ productByHandle: { variants: conn((handle === "one" ? ["A", "B"] : ["C"]).map((s) => ({ title: s, sku: s, inventoryItem: { id: `t${s}`, tracked: true } }))) } }),
    SetStock: { inventorySetQuantities: { userErrors: [] } },
  });
  const r = await runEngine({ source, target, types: ["inventory"], mode: "sync" });
  const set = target.sent("SetStock").flatMap((v) => v.input.quantities).map((q) => `${q.inventoryItemId}@${q.locationId}=${q.quantity}`);
  assert.deepEqual(set.sort(), ["tA@T1=3", "tA@T2=9", "tB@T1=5", "tC@T1=7"], r.logs.join("\n"));
  assert.equal(target.sent("TargetVariantStock").length, 2);
});

// ── Shopify's daily limit for new variants ───────────────────────────────────
test("the daily variant limit ends the new products with one clear line", async () => {
  const list = [1, 2, 3, 4].map((i) => product({ id: `gid://shopify/Product/${i}`, handle: `p${i}`, title: `P${i}`, variants: [variant({ id: `v${i}`, sku: `S${i}` })] }));
  const target = targetStore([], {
    CreateProduct: () => ({ productCreate: { userErrors: [{ field: null, message: "Daily variant creation limit reached. Please try again later." }] } }),
  });
  const r = await runEngine({ source: sourceStore(list), target, mode: "migrate" });
  assert.equal(target.sent("CreateProduct").length, 1);
  assert.equal(r.failed, 4);
  assert.ok(r.logs.some((l) => /daily limit for new variants.*3 more new product.*tomorrow/.test(l)), r.logs.join("\n"));
});

// ── customers ────────────────────────────────────────────────────────────────
test("a customer without email and phone isn't made twice by two runs in a row", async () => {
  const c = { id: "gid://shopify/Customer/7", firstName: "Jo", tags: [], metafields: conn([]), addressesV2: conn([]), addresses: [] };
  const target = client({
    CreatedTags: { nodes: [{ id: "gid://shopify/Customer/70", tags: ["zss-customer-7"] }] },
  });
  const src = { graphql: async (q) => ({ json: async () => ({ data: /\bcustomers\(/.test(q) ? { customers: conn([c]) } : {} }) }) };
  const r = await runEngine({
    source: src, target, types: ["customers"], mode: "migrate",
    recentCreatedItems: async (type) => (type === "Customer" ? ["gid://shopify/Customer/70"] : []),
  });
  assert.equal(r.skipped, 1, r.logs.join("\n"));
  assert.ok(!target.log.some(([op]) => /Create/.test(op || "") && op !== "CreatedTags"));
});
test("a deletion request for customer 12 leaves the lines of customer 123", async () => {
  const { redactCustomerFromLogs } = await load("redact.server.js");
  const out = redactCustomerFromLogs(["✓ Customer: a*** (c#12)", "✓ Customer: b*** (c#123)", "c#12"], { tag: "c#12" });
  assert.match(out[0], /removed/);
  assert.equal(out[1], "✓ Customer: b*** (c#123)");
  assert.match(out[2], /removed/);
});
test("a deletion request reads a store's logs one at a time", async () => {
  const { action } = await load("routes/webhooks.customers.redact.jsx");
  const db = memoryDb({
    migrationJob: { rows: [1, 2].map((i) => ({ id: `j${i}`, shop: SHOP, sourceShop: SRC, logJson: JSON.stringify([`c#${i}`]) })) },
    jobLogChunk: { rows: [1, 2].map((i) => ({ id: `k${i}`, jobId: `j${i}`, seq: 0, linesJson: JSON.stringify([`c#${i}`]) })) },
    jobCreatedItem: {},
  });
  for (const [m, f] of [["migrationJob", "logJson"], ["jobLogChunk", "linesJson"]]) {
    const many = db[m].findMany;
    db[m].findMany = async (a) => { assert.ok(a.select && !a.select[f], `${m}.${f} read for all rows`); return many(a); };
  }
  stub.db = db;
  stub.webhook = async () => ({ shop: SHOP, topic: "CUSTOMERS_REDACT", payload: { customer: { id: 2 } } });
  await action({ request: new Request("https://x/", { method: "POST" }) });
  assert.match(db.tables.migrationJob[1].logJson, /removed/);
  assert.match(db.tables.jobLogChunk[1].linesJson, /removed/);
  assert.equal(db.tables.migrationJob[0].logJson, '["c#1"]');
});

// ── runs cut off by a restart, or given up while still going ─────────────────
test("a run from before this server started is given up after 2 minutes, its own after 10", async () => {
  const { failStaleJobs } = await load("jobs.server.js");
  const ago = (min) => new Date(Date.now() - min * 60000);
  const row = (id, created, updated) => ({ id, shop: SHOP, sourceShop: SRC, status: "running", mode: "migrate", createdAt: created, updatedAt: updated });
  const db = memoryDb({ migrationJob: { rows: [row("old", ago(600), ago(3)), row("alive", ago(600), ago(1)), row("own", new Date(), ago(3)), row("own-dead", new Date(), ago(11))] } });
  stub.db = db;
  await failStaleJobs(SHOP);
  assert.deepEqual(db.tables.migrationJob.map((j) => j.status), ["failed", "running", "running", "failed"]);
});
test("a run whose row was given up stops, so two runs never copy side by side", async () => {
  const J = await load("jobs.server.js");
  const list = Array.from({ length: 30 }, (_, i) => product({ id: `gid://shopify/Product/${i + 1}`, handle: `p${i}`, title: `P${i}`, variants: [variant({ id: `v${i}`, sku: `S${i}` })] }));
  const tables = Object.fromEntries("session storeConnection subscription jobCreatedItem jobLogChunk mediaLink productLink syncBackup usageCounter syncSchedule pendingProductSync".split(" ").map((t) => [t, {}]));
  const db = memoryDb({ ...tables, migrationJob: {} });
  stub.db = new Proxy(db, { get: (d, k) => d[k] ?? new Proxy({}, { get: () => async () => null }) });
  const target = targetStore([]);
  const source = sourceStore(list);
  stub.admin = async (shop) => ({ admin: shop === SRC ? source : target });
  let n = 0;
  const create = target.graphql;
  target.graphql = async (q, o) => {
    if (/productCreate\(/.test(q) && ++n === 3) {
      db.tables.migrationJob[0].status = "failed"; // the sweep gave it up
      await new Promise((f) => setTimeout(f, 20));
      for (let i = 0; i < 50; i++) await new Promise((f) => setImmediate(f));
    }
    return create.call(target, q, o);
  };
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = (fn) => realInterval(fn, 1);
  try {
    await J.startMigrationJob({ shop: SHOP, sourceShop: SRC, mode: "migrate", types: ["products"], limits: {} });
  } finally {
    globalThis.setInterval = realInterval;
  }
  for (const end = Date.now() + 8000; !db.tables.migrationJob[0].finishedAt && Date.now() < end; ) await new Promise((f) => setImmediate(f));
  assert.equal(db.tables.migrationJob[0].status, "stopped");
  assert.ok(target.products.length < 30, `${target.products.length} products`);
});
test("a run the plan limit cut short says so in its result", async () => {
  const list = [1, 2, 3].map((i) => product({ id: `gid://shopify/Product/${i}`, handle: `p${i}`, title: `P${i}`, variants: [variant({ id: `v${i}`, sku: `S${i}` })] }));
  for (const mode of ["migrate", "sync"]) {
    const some = await runEngine({ source: sourceStore(list), target: targetStore([]), mode, limits: { products: 2 } });
    assert.equal(some.created, 2);
    assert.equal(some.limitReached, true);
    const all = await runEngine({ source: sourceStore(list), target: targetStore([]), mode, limits: { products: 9 } });
    assert.equal(all.limitReached, false);
  }
});
test("every table on the merchant pages scrolls inside its card on a phone", async () => {
  const { readFileSync } = await import("node:fs");
  for (const f of ["app.preview", "app.rules", "app.backups", "app.history"]) {
    const src = readFileSync(new URL(`../app/routes/${f}.jsx`, import.meta.url), "utf8");
    for (const m of src.matchAll(/<table className/g)) {
      assert.match(src.slice(Math.max(0, m.index - 120), m.index), /className="(zs-table-wrap|zs-scroll|zs-bd-wrap)"/, `${f} at ${m.index}`);
    }
  }
});
test("webhooks: an endless body is refused before it fills the memory; a real one is verified as sent", async () => {
  const { authenticateWebhook } = await load("lib/webhook-auth.server.js");
  const { createHmac } = await import("node:crypto");
  process.env.SHOPIFY_API_SECRET = "test";
  let seen = null;
  stub.webhook = async (r) => { seen = await r.text(); throw bare500(); };
  let given = 0;
  const body = new ReadableStream({ pull(c) { given++; if (given > 200) return c.close(); c.enqueue(new Uint8Array(1024 * 1024)); } });
  const big = await authenticateWebhook(new Request("https://x/", { method: "POST", body, duplex: "half" })).catch((e) => e);
  assert.equal(big.status, 413);
  assert.ok(given < 30);
  assert.equal(seen, null);
  const text = JSON.stringify({ shop_domain: SHOP, note: "é" });
  const headers = { "x-shopify-hmac-sha256": createHmac("sha256", "test").update(text).digest("base64"), "x-shopify-shop-domain": SHOP, "x-shopify-topic": "shop/redact" };
  const ok = await authenticateWebhook(new Request("https://x/", { method: "POST", body: text, headers }));
  assert.equal(seen, text);
  assert.equal(ok.topic, "SHOP_REDACT");
  const forged = await authenticateWebhook(new Request("https://x/", { method: "POST", body: text + " ", headers })).catch((e) => e);
  assert.equal(forged.status, 401);
});
test("images inside a text that still load from the source store are named in the run", async () => {
  const html = (src) => `<p>x</p><img src="${src}">`;
  const list = ["https://cdn.shopify.com/s/files/1/2/files/a.png", "//old.com/cdn/shop/files/b.png", "https://other.example/c.png"].map((u, i) =>
    product({ id: `gid://shopify/Product/${i}`, handle: `p${i}`, title: `P${i}`, descriptionHtml: html(u), variants: [variant({ id: `v${i}`, sku: `S${i}` })] }));
  const r = await runEngine({ source: sourceStore(list), target: targetStore([]), mode: "migrate" });
  assert.ok(r.logs.some((l) => /^⚠ 2 description.*before you close it/.test(l)), r.logs.join("\n"));
});
