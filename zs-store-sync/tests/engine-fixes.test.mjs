import { test } from "node:test";
import assert from "node:assert/strict";
import { exactSkuHit, sameSku } from "../app/lib/sku-match.js";
import {
  classifyGqlError,
  isSafeToResendMutation,
  isMutation,
  transientDelayMs,
  TRANSIENT_RETRIES,
} from "../app/lib/gql-errors.js";
import { pageRest } from "../app/lib/paging.js";
import { refreshingAdmin } from "../app/lib/refreshing-admin.js";
import { logChunksToWrite, LOG_CHUNK_LINES } from "../app/lib/log-chunks.js";
import {
  productSnapshot,
  productWouldChange,
  productRestoreInputs,
  oldestBackupPerItem,
  articleSnapshot,
  articleWouldChange,
  articleRestoreInput,
  menuSnapshot,
  menuRestoreInput,
} from "../app/lib/backup-core.js";

// ── exact SKU match ──────────────────────────────────────────────────────────
test("a fuzzy SKU search hit is only used when the SKU is exactly equal", () => {
  const hits = [{ id: "A", sku: "AB-10" }, { id: "B", sku: "ab-1" }, { id: "C", sku: " AB-1 " }];
  assert.equal(exactSkuHit(hits, "AB-1")?.id, "C"); // trimmed, case kept
  assert.equal(exactSkuHit(hits, "AB-2"), null);
  assert.equal(exactSkuHit([{ node: { id: "E", sku: "X" } }], "X")?.id, "E"); // edges too
  assert.equal(exactSkuHit(null, "X"), null);
  assert.equal(sameSku("", ""), false); // an empty SKU never matches
});

// ── retry classifier ─────────────────────────────────────────────────────────
const httpErr = (code) => Object.assign(new Error(`HTTP ${code}`), { response: { code } });

test("errors are sorted into throttle / auth / transient / fatal", () => {
  assert.equal(classifyGqlError(httpErr(401)), "auth");
  assert.equal(classifyGqlError(httpErr(429)), "throttled");
  assert.equal(classifyGqlError(httpErr(500)), "transient");
  assert.equal(classifyGqlError(httpErr(503)), "transient");
  assert.equal(classifyGqlError(httpErr(404)), "fatal");
  assert.equal(classifyGqlError(Object.assign(new Error("x"), { name: "HttpRequestError" })), "transient");
  assert.equal(classifyGqlError(new Error("read ECONNRESET")), "transient");
  assert.equal(classifyGqlError(Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } })), "transient");
  assert.equal(classifyGqlError(new Error("Field 'x' doesn't exist on type 'Product'")), "fatal");
  const throttled = Object.assign(new Error("Throttled"), {
    body: { errors: { graphQLErrors: [{ extensions: { code: "THROTTLED" } }] } },
  });
  assert.equal(classifyGqlError(throttled), "throttled");
  // a 200 carrying GraphQL errors is never a network blip, whatever it says
  const gqlErr = Object.assign(new Error("Network setting is invalid"), { response: { status: 200 } });
  assert.equal(classifyGqlError(gqlErr), "fatal");
});

test("mutations are only resent when they surely never ran", () => {
  assert.equal(isMutation("#graphql\n  mutation X { a }"), true);
  assert.equal(isMutation("query X { a }"), false);
  assert.equal(isSafeToResendMutation(httpErr(503)), true);
  assert.equal(isSafeToResendMutation(httpErr(502)), true);
  assert.equal(isSafeToResendMutation(httpErr(500)), false);
  assert.equal(isSafeToResendMutation(new Error("connect ECONNREFUSED")), true);
  assert.equal(isSafeToResendMutation(new Error("read ECONNRESET")), false);
  assert.equal(TRANSIENT_RETRIES, 4);
  assert.deepEqual([1, 2, 3, 4].map(transientDelayMs), [1000, 2000, 4000, 8000]);
});

// ── paging helper ────────────────────────────────────────────────────────────
test("pageRest reads every remaining page and closes the connection", async () => {
  const conn = { edges: [{ node: 1 }], pageInfo: { hasNextPage: true, endCursor: "c1" } };
  const pages = {
    c1: { edges: [{ node: 2 }, { node: 3 }], pageInfo: { hasNextPage: true, endCursor: "c2" } },
    c2: { edges: [{ node: 4 }], pageInfo: { hasNextPage: false, endCursor: "c3" } },
  };
  const asked = [];
  const added = await pageRest(conn, async (c) => (asked.push(c), pages[c]));
  assert.equal(added, 3);
  assert.deepEqual(conn.edges.map((e) => e.node), [1, 2, 3, 4]);
  assert.deepEqual(asked, ["c1", "c2"]);
  assert.equal(conn.pageInfo.hasNextPage, false);
});

test("pageRest does nothing without a next page and stops on a broken API", async () => {
  assert.equal(await pageRest({ edges: [], pageInfo: { hasNextPage: false } }, () => assert.fail()), 0);
  assert.equal(await pageRest(null, () => assert.fail()), 0);
  // keeps claiming more but returns nothing: stops instead of looping
  const conn = { edges: [], pageInfo: { hasNextPage: true, endCursor: "a" } };
  let calls = 0;
  await pageRest(conn, async () => (calls++, { edges: [], pageInfo: { hasNextPage: true, endCursor: "a" } }));
  assert.equal(calls, 1);
  // a cursor that never ends is capped
  const loop = { edges: [], pageInfo: { hasNextPage: true, endCursor: "a" } };
  let n = 0;
  await pageRest(loop, async () => (n++, { edges: [{}], pageInfo: { hasNextPage: true, endCursor: "a" } }), { maxPages: 5 });
  assert.equal(n, 5);
});

// ── admin client that refreshes its token ────────────────────────────────────
test("refreshingAdmin reloads before the token expires and on demand", async () => {
  let now = 0;
  let loads = 0;
  const loader = async () => {
    loads++;
    const n = loads;
    return {
      session: { expires: new Date(now + 60 * 60 * 1000) },
      admin: { graphql: async () => `client${n}` },
    };
  };
  const admin = await refreshingAdmin(loader, { now: () => now }).ready();
  assert.equal(loads, 1);
  assert.equal(await admin.graphql("q"), "client1");
  now += 30 * 60 * 1000; // half an hour: still fine
  assert.equal(await admin.graphql("q"), "client1");
  now += 26 * 60 * 1000; // within 5 minutes of expiry: fresh client
  assert.equal(await admin.graphql("q"), "client2");
  await admin.refresh(); // what gql() does on a 401
  assert.equal(await admin.graphql("q"), "client3");
});

test("concurrent refreshes share one load", async () => {
  let loads = 0;
  const admin = refreshingAdmin(async () => {
    loads++;
    await new Promise((r) => setTimeout(r, 5));
    return { session: {}, admin: { graphql: async () => "ok" } };
  });
  await Promise.all([admin.graphql("a"), admin.graphql("b"), admin.refresh()]);
  assert.equal(loads, 1);
});

// ── full-log chunks ──────────────────────────────────────────────────────────
test("log chunks: full chunks while running, the rest at the end", () => {
  const logs = Array.from({ length: LOG_CHUNK_LINES * 2 + 7 }, (_, i) => `line ${i}`);
  const mid = logChunksToWrite(logs, 0, 0);
  assert.equal(mid.rows.length, 2);
  assert.deepEqual(mid.rows.map((r) => r.seq), [0, 1]);
  assert.equal(mid.next, LOG_CHUNK_LINES * 2);
  assert.equal(logChunksToWrite(logs, mid.next, mid.nextSeq).rows.length, 0);
  const end = logChunksToWrite(logs, mid.next, mid.nextSeq, { final: true });
  assert.equal(end.rows.length, 1);
  assert.equal(end.rows[0].seq, 2);
  assert.equal(end.rows[0].lines.length, 7);
  const all = [...mid.rows, ...end.rows].flatMap((r) => r.lines);
  assert.deepEqual(all, logs); // nothing lost, nothing doubled
});

// ── backup snapshot fields ───────────────────────────────────────────────────
const target = {
  title: "Shirt",
  handle: "shirt",
  descriptionHtml: "",
  vendor: "",
  productType: "",
  tags: [],
  status: "ACTIVE",
  templateSuffix: null,
  seo: {},
  category: { id: "gid://shopify/TaxonomyCategory/aa" },
  requiresSellingPlan: false,
  metafields: { edges: [] },
  variants: {
    edges: [
      {
        node: {
          id: "V1",
          price: "10.00",
          compareAtPrice: null,
          sku: "S-1",
          barcode: "",
          taxable: true,
          inventoryPolicy: "DENY",
          inventoryItem: {
            tracked: true,
            requiresShipping: true,
            countryCodeOfOrigin: "US",
            harmonizedSystemCode: "6109",
            unitCost: { amount: "4.0" },
            measurement: { weight: null },
          },
          metafields: { edges: [{ node: { namespace: "custom", key: "fit", type: "single_line_text_field", value: "slim" } }] },
        },
      },
    ],
  },
};
const same = { price: "10.00", sku: "S-1", barcode: "", taxable: true, inventoryPolicy: "DENY", tracked: true, cost: "4.00" };
const input = { title: "Shirt", handle: "shirt", status: "ACTIVE", category: "gid://shopify/TaxonomyCategory/aa", requiresSellingPlan: false };

test("snapshot keeps category, selling plan rule and every variant selling field", () => {
  const snap = productSnapshot(target, [], ["custom.fit", "custom.care"]);
  assert.equal(snap.category, "gid://shopify/TaxonomyCategory/aa");
  assert.equal(snap.requiresSellingPlan, false);
  const v = snap.variants[0];
  assert.equal(v.taxable, true);
  assert.equal(v.inventoryPolicy, "DENY");
  assert.equal(v.tracked, true);
  assert.equal(v.requiresShipping, true);
  assert.equal(v.countryCodeOfOrigin, "US");
  assert.equal(v.harmonizedSystemCode, "6109");
  assert.equal(v.cost, "4.0");
  assert.deepEqual(v.metafields, [
    { namespace: "custom", key: "fit", type: "single_line_text_field", value: "slim" },
    { namespace: "custom", key: "care", absent: true },
  ]);
});

test("a change to any of those fields is backed up; an identical sync isn't", () => {
  const snap = productSnapshot(target, [], ["custom.fit"]);
  assert.equal(productWouldChange(snap, input, [same]), false);
  assert.equal(productWouldChange(snap, { ...input, category: "gid://shopify/TaxonomyCategory/bb" }, [same]), true);
  assert.equal(productWouldChange(snap, { ...input, requiresSellingPlan: true }, [same]), true);
  assert.equal(productWouldChange(snap, input, [{ ...same, inventoryPolicy: "CONTINUE" }]), true);
  assert.equal(productWouldChange(snap, input, [{ ...same, cost: "5" }]), true);
  assert.equal(productWouldChange(snap, input, [{ ...same, harmonizedSystemCode: "6110" }]), true);
  assert.equal(
    productWouldChange(snap, input, [{ ...same, metafields: [{ namespace: "custom", key: "fit", value: "loose" }] }]),
    true,
  );
  assert.equal(
    productWouldChange(snap, input, [{ ...same, metafields: [{ namespace: "custom", key: "fit", value: "slim" }] }]),
    false,
  );
});

test("restore puts the selling fields and variant metafields back", () => {
  const snap = productSnapshot(target, [], ["custom.fit", "custom.care"]);
  const { product, variants, metafields } = productRestoreInputs("P1", snap, ["V1"]);
  assert.equal(product.category, "gid://shopify/TaxonomyCategory/aa");
  assert.equal(product.requiresSellingPlan, false);
  assert.equal(variants[0].taxable, true);
  assert.equal(variants[0].inventoryPolicy, "DENY");
  assert.deepEqual(variants[0].inventoryItem, {
    sku: "S-1",
    tracked: true,
    requiresShipping: true,
    countryCodeOfOrigin: "US",
    harmonizedSystemCode: "6109",
    cost: "4.0",
  });
  assert.deepEqual(metafields.set, [{ ownerId: "V1", namespace: "custom", key: "fit", type: "single_line_text_field", value: "slim" }]);
  assert.deepEqual(metafields.remove, [{ ownerId: "V1", namespace: "custom", key: "care" }]);
});

test("old snapshots without the new fields restore as before", () => {
  const old = { ...productSnapshot(target, []) };
  delete old.category;
  delete old.requiresSellingPlan;
  old.variants = [{ id: "V1", price: "1", compareAtPrice: null, sku: "", barcode: "", weight: null }];
  const { product, variants, metafields } = productRestoreInputs("P1", old, ["V1"]);
  assert.equal("category" in product, false);
  assert.equal("requiresSellingPlan" in product, false);
  assert.deepEqual(Object.keys(variants[0]).sort(), ["barcodes", "compareAtPrice", "id", "inventoryItem", "price"]);
  assert.deepEqual(metafields, { set: [], remove: [] });
});

// ── restore: oldest backup per item wins ─────────────────────────────────────
test("restore uses the oldest backup of an item, the newer ones are superseded", () => {
  const rows = [
    { id: 1, kind: "product", gid: "P1" },
    { id: 2, kind: "page", gid: "G1" },
    { id: 3, kind: "product", gid: "P1" },
    { id: 4, kind: "product", gid: "P2" },
    { id: 5, kind: "page", gid: "G1" },
  ];
  const { restore, superseded } = oldestBackupPerItem(rows);
  assert.deepEqual(restore.map((r) => r.id), [1, 2, 4]);
  assert.deepEqual(superseded.map((r) => r.id), [3, 5]);
});

// ── article and menu backups ─────────────────────────────────────────────────
test("article backup: snapshot, change check and restore input", () => {
  const ta = {
    title: "Post",
    handle: "post",
    body: "<p>a</p>",
    summary: null,
    tags: ["x"],
    isPublished: true,
    templateSuffix: null,
    author: { name: "Ann" },
    metafields: { edges: [] },
  };
  const snap = articleSnapshot(ta, []);
  assert.equal(articleWouldChange(snap, { title: "Post", body: "<p>a</p>", tags: ["x"], isPublished: true, author: { name: "Ann" } }), false);
  assert.equal(articleWouldChange(snap, { body: "<p>b</p>" }), true);
  const r = articleRestoreInput("A1", snap);
  assert.equal(r.id, "A1");
  assert.equal(r.article.author.name, "Ann");
  assert.equal(r.article.summary, "");
});

test("menu backup keeps resource links by id and plain links by url", () => {
  const snap = menuSnapshot({
    title: "Main",
    handle: "main-menu",
    items: [
      { title: "Home", type: "FRONTPAGE", url: "/", resourceId: null, tags: [] },
      { title: "Shoes", type: "COLLECTION", url: "/collections/shoes", resourceId: "gid://shopify/Collection/1", tags: [], items: [
        { title: "Blog", type: "HTTP", url: "https://x.test", resourceId: null, tags: [] },
      ] },
    ],
  });
  assert.deepEqual(snap.items[0], { title: "Home", type: "FRONTPAGE", tags: [] });
  assert.deepEqual(snap.items[1].resourceId, "gid://shopify/Collection/1");
  assert.equal("url" in snap.items[1], false);
  assert.equal(snap.items[1].items[0].url, "https://x.test");
  assert.deepEqual(menuRestoreInput("M1", snap), { id: "M1", title: "Main", handle: "main-menu", items: snap.items });
});
