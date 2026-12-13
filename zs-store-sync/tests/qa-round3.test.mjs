import { test } from "node:test";
import assert from "node:assert/strict";
import { usableCodes, missingCodeBatches, extraCodeBatches, collectRedeemCodeNodes } from "../app/lib/discount-codes.js";
import { mediaToAdd } from "../app/lib/media-plan.js";
import { undoOrder, createdStamp } from "../app/lib/undo-gids.js";
import { failureMemory, mediaFailureKey } from "../app/lib/media-failures.js";
import { collectionSnapshot, collectionWouldChange, collectionRestoreInput } from "../app/lib/backup-core.js";

// ── redeem codes ─────────────────────────────────────────────────────────────
test("codes used up on the source are left out when each code has a usage limit", () => {
  const nodes = [
    { code: "A", asyncUsageCount: 0 },
    { code: "B", asyncUsageCount: 1 },
    { code: "C", asyncUsageCount: 3 },
  ];
  assert.deepEqual(usableCodes(nodes, 1), { codes: ["A"], used: 2 });
  assert.deepEqual(usableCodes(nodes, 2), { codes: ["A", "B"], used: 1 });
  // no limit: every code stays, however often it was used
  assert.deepEqual(usableCodes(nodes, null), { codes: ["A", "B", "C"], used: 0 });
});

test("code pages carry the usage count", async () => {
  const nodes = await collectRedeemCodeNodes(async () => ({
    pageInfo: { hasNextPage: false },
    edges: [{ node: { code: "X", asyncUsageCount: 2 } }, { node: { code: "Y" } }],
  }));
  assert.deepEqual(nodes, [
    { code: "X", asyncUsageCount: 2 },
    { code: "Y", asyncUsageCount: 0 },
  ]);
});

test("a partly copied discount only gets the codes it lacks", () => {
  const batches = missingCodeBatches(["a", "B", "c", "D"], ["A", "b"]);
  assert.deepEqual(batches, [[{ code: "c" }, { code: "D" }]]);
  assert.deepEqual(missingCodeBatches(["A"], ["a"]), []);
  // the old helper still skips only the primary
  assert.deepEqual(extraCodeBatches(["P", "Q"], "p"), [[{ code: "Q" }]]);
});

// ── product media on sync ────────────────────────────────────────────────────
const img = (name, status = "READY") => ({ mediaContentType: "IMAGE", status, image: { url: `https://cdn/x/${name}` } });

test("media are not compared while any on the product is still processing", () => {
  const plan = mediaToAdd([img("a.jpg"), img("b.jpg")], [img("a.jpg"), { mediaContentType: "VIDEO", status: "PROCESSING" }]);
  assert.deepEqual(plan, { wait: 1 });
  const uploaded = mediaToAdd([img("a.jpg")], [{ mediaContentType: "IMAGE", status: "UPLOADED" }]);
  assert.deepEqual(uploaded, { wait: 1 });
});

test("additions are capped at how many media the source has over the product", () => {
  // the target has a renamed copy (can't be matched) plus a.jpg: nothing more to add
  const plan = mediaToAdd([img("a.jpg"), img("b.jpg")], [img("a.jpg"), img("renamed.jpg")]);
  assert.deepEqual(plan.add, []);
  const room = mediaToAdd([img("a.jpg"), img("b.jpg"), img("c.jpg")], [img("a.jpg")]);
  assert.equal(room.add.length, 2);
  const capped = mediaToAdd([img("a.jpg"), img("b.jpg"), img("c.jpg")], [img("x.jpg"), img("y.jpg")]);
  assert.equal(capped.add.length, 1);
  // a failed media counts toward the product's media but doesn't block
  const failed = mediaToAdd([img("a.jpg"), img("b.jpg")], [{ mediaContentType: "IMAGE", status: "FAILED" }]);
  assert.equal(failed.add.length, 1);
});

// ── failed media memory ──────────────────────────────────────────────────────
test("a source file is not tried again after two failures, until the entry expires", () => {
  let now = 0;
  const mem = failureMemory({ ttlMs: 1000, now: () => now });
  const k = mediaFailureKey("a.myshopify.com>b.myshopify.com", "gid://shopify/Video/1");
  assert.equal(mem.blocked(k), false);
  mem.fail(k);
  assert.equal(mem.blocked(k), false);
  mem.fail(k);
  assert.equal(mem.blocked(k), true);
  now = 1001;
  assert.equal(mem.blocked(k), false);
  mem.fail(k);
  mem.clear(k);
  assert.equal(mem.blocked(k), false);
  assert.equal(mediaFailureKey(null, "x"), null);
  assert.equal(mem.blocked(null), false);
});

// ── undo order ───────────────────────────────────────────────────────────────
test("stamps strictly increase even within one millisecond", () => {
  const stamp = createdStamp(() => 1000);
  const a = stamp();
  const b = stamp();
  const c = stamp();
  assert.ok(a < b && b < c);
});

test("undo removes newest first; equal times fall back to children before parents", () => {
  const t = (ms) => new Date(ms);
  const items = [
    { gid: "gid://shopify/Segment/1", createdAt: t(1) },
    { gid: "gid://shopify/DiscountCodeNode/2", createdAt: t(2) },
    { gid: "gid://shopify/Blog/3", createdAt: t(5) },
    { gid: "gid://shopify/Article/4", createdAt: t(5) },
    { gid: "gid://shopify/MetaobjectDefinition/5", createdAt: t(5) },
    { gid: "gid://shopify/Metaobject/6", createdAt: t(5) },
  ];
  const order = undoOrder(items).map((i) => i.gid.split("/")[3]);
  assert.deepEqual(order, ["Article", "Metaobject", "Blog", "MetaobjectDefinition", "DiscountCodeNode", "Segment"]);
});

// ── collection backup ────────────────────────────────────────────────────────
test("collection backup keeps sort order and status conditions; rules compare without definition ids", () => {
  const rule = (defId) => ({
    column: "PRODUCT_METAFIELD_DEFINITION",
    relation: "EQUALS",
    condition: "cotton",
    conditionObject: { metafieldDefinition: { id: defId, namespace: "custom", key: "material", ownerType: "PRODUCT", type: { name: "single_line_text_field" } } },
  });
  const tc = {
    title: "Cotton",
    handle: "cotton",
    descriptionHtml: "",
    sortOrder: "BEST_SELLING",
    ruleSet: { appliedDisjunctively: false, rules: [rule("gid://shopify/MetafieldDefinition/TARGET")] },
    sources: [{ inclusion: { conditions: [{ __typename: "CollectionSourceInclusionConditionProductStatus", relation: "EQUALS", values: ["ACTIVE"], matchType: "ANY" }] } }],
  };
  const snap = collectionSnapshot(tc, []);
  assert.equal(snap.sortOrder, "BEST_SELLING");
  assert.equal(snap.statusConditions.length, 1);
  const sourceRules = { appliedDisjunctively: false, rules: [rule("gid://shopify/MetafieldDefinition/SOURCE")] };
  const status = [{ productStatus: { relation: "EQUALS", values: ["ACTIVE"], matchType: "ANY" } }];
  const input = { title: "Cotton", handle: "cotton", descriptionHtml: "", sortOrder: "BEST_SELLING" };
  assert.equal(collectionWouldChange(snap, input, sourceRules, status), false);
  assert.equal(collectionWouldChange(snap, { ...input, sortOrder: "PRICE_ASC" }, sourceRules, status), true);
  assert.equal(collectionWouldChange(snap, input, { ...sourceRules, appliedDisjunctively: true }, status), true);
  assert.equal(collectionWouldChange(snap, input, sourceRules, []), true);
  assert.equal(collectionRestoreInput("C1", snap).collection.sortOrder, "BEST_SELLING");
});
