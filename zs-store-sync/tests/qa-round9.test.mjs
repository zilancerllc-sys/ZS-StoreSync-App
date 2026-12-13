import { test } from "node:test";
import assert from "node:assert/strict";
import {
  matchNames,
  mediaName,
  missingMedia,
  mediaToAdd,
  pairAddedMedia,
  variantMediaLinks,
  variantMediaPlan,
} from "../app/lib/media-plan.js";
import { reportRows } from "../app/lib/job-report.js";
import { inputUnchanged, sameMetafieldValue, PRODUCT_FIELDS, ARTICLE_FIELDS, COLLECTION_FIELDS } from "../app/lib/sync-unchanged.js";
import { makeDryRunPlan } from "../app/lib/dry-run-plan.js";
import { makeWarnOnce } from "../app/lib/warn-once.js";
import { sameFileName } from "../app/lib/media-plan.js";

const U1 = "25384771-d8f2-49bc-bc84-95438b19e219";
const U2 = "0a1b2c3d-1111-2222-3333-444455556666";
const U3 = "9f9f9f9f-aaaa-bbbb-cccc-ddddeeeeffff";
const img = (name, id, status = "READY") => ({ id, mediaContentType: "IMAGE", status, image: { url: `https://cdn/x/${name}?v=1` } });

// ── M1: names that already end in a uuid ─────────────────────────────────
test("a copy is the source name plus one Shopify suffix, also when the source name ends in a uuid", () => {
  // the live case: 4_<u1>.png copied as 4_<u1>_<u2>.png
  assert.deepEqual([...matchNames([`4_${U1}.png`], [`4_${U1}_${U2}.png`])], [[0, 0]]);
  // plain names, exact and suffixed
  assert.deepEqual([...matchNames(["a.jpg"], ["a.jpg"])], [[0, 0]]);
  assert.deepEqual([...matchNames(["a.jpg"], [`a_${U2}.jpg`])], [[0, 0]]);
  // tolerant fallback: both renamed differently
  assert.deepEqual([...matchNames([`4_${U1}.png`], [`4_${U3}.png`])], [[0, 0]]);
  // different files don't match
  assert.equal(matchNames(["a.jpg"], ["b.jpg"]).size, 0);
  // one target serves one source; the exact pairing wins over the loose one
  const m = matchNames([`4_${U1}.png`, "4.png"], ["4.png", `4_${U1}_${U2}.png`]);
  assert.equal(m.get(0), 1);
  assert.equal(m.get(1), 0);
});

test("variant images link when the source file name ends in a uuid", () => {
  const sourceVariants = [
    { sku: "BAG-1", title: "Red", selectedOptions: [{ name: "Color", value: "Red" }], imageKey: `4_${U1}.png`, imageId: "s4" },
    { sku: "BAG-2", title: "Blue", selectedOptions: [{ name: "Color", value: "Blue" }], imageKey: "5.png", imageId: "s5" },
  ];
  const targetVariants = [
    { id: "v1", sku: "BAG-1", selectedOptions: [{ name: "Color", value: "Red" }] },
    { id: "v2", sku: "BAG-2", selectedOptions: [{ name: "Color", value: "Blue" }] },
  ];
  const targetMedia = [
    { id: "t4", key: `4_${U1}_${U2}.png` },
    { id: "t5", key: `5_${U3}.png` },
  ];
  const res = variantMediaLinks(sourceVariants, targetVariants, targetMedia);
  assert.deepEqual(res.plan, [
    { variantId: "v1", mediaIds: ["t4"] },
    { variantId: "v2", mediaIds: ["t5"] },
  ]);
  assert.deepEqual(res.unlinked, []);
  assert.deepEqual(variantMediaPlan(sourceVariants, targetVariants, targetMedia), res.plan);
});

test("a known copy (MediaLink / create pairing) is used before the file name", () => {
  const sv = [{ sku: "A", selectedOptions: [{ name: "C", value: "x" }], imageKey: "a.jpg", imageId: "s1" }];
  const tv = [{ id: "v1", sku: "A", selectedOptions: [{ name: "C", value: "x" }] }];
  // renamed beyond recognition, but paired at create
  const res = variantMediaLinks(sv, tv, [{ id: "t9", key: "renamed.jpg" }], new Map([["s1", "t9"]]));
  assert.deepEqual(res.plan, [{ variantId: "v1", mediaIds: ["t9"] }]);
  // a link to media no longer on the product falls back to the name
  const back = variantMediaLinks(sv, tv, [{ id: "t2", key: "a.jpg" }], new Map([["s1", "gone"]]));
  assert.deepEqual(back.plan, [{ variantId: "v1", mediaIds: ["t2"] }]);
});

test("variant images that can't be linked are reported, with the reason", () => {
  const sv = [
    { sku: "A", title: "Red", selectedOptions: [{ name: "C", value: "Red" }], imageKey: "red.jpg", imageId: "s1" },
    { sku: "B", title: "Blue", selectedOptions: [{ name: "C", value: "Blue" }], imageKey: "blue.jpg", imageId: "s2" },
    { sku: "C", title: "Green", selectedOptions: [{ name: "C", value: "Green" }], imageKey: "green.jpg", imageId: "s3" },
  ];
  const tv = [
    { id: "v1", sku: "A", selectedOptions: [{ name: "C", value: "Red" }] },
    { id: "v3", sku: "C", selectedOptions: [{ name: "C", value: "Green" }], hasMedia: true },
  ];
  const res = variantMediaLinks(sv, tv, [{ id: "t3", key: "green.jpg" }]);
  assert.deepEqual(res.plan, []);
  assert.deepEqual(res.unlinked, [
    { label: "Red", reason: "no-image" },
    { label: "Blue", reason: "no-variant" },
  ]);
});

test("sync doesn't add a uuid-named source image again when its copy is on the product", () => {
  const src = [img(`4_${U1}.png`, "s1"), img("b.jpg", "s2")];
  const plan = mediaToAdd(src, [img(`4_${U1}_${U2}.png`, "t1"), img(`b_${U3}.jpg`, "t2")]);
  assert.deepEqual(plan, { add: [], linked: 0 });
  assert.deepEqual(missingMedia(src, [img(`4_${U1}_${U2}.png`, "t1")]).map((m) => m.id), ["s2"]);
  // two distinct source files that only differ by a uuid are both copied
  const both = mediaToAdd([img("4.png", "s1"), img(`4_${U1}.png`, "s2")], [img("4.png", "t1")]);
  assert.deepEqual(both.add.map((m) => m.id), ["s2"]);
});

test("added media pair by name when the response holds extra media, uuid names included", () => {
  const sent = [img(`4_${U1}.png`, "s1"), img("b.jpg", "s2")];
  const fresh = [img("other.jpg", "t7"), img(`4_${U1}_${U2}.png`, "t8"), { id: "t9" }];
  assert.deepEqual(pairAddedMedia(sent, fresh), [{ sourceId: "s1", targetId: "t8" }]);
  assert.equal(mediaName(img("Shirt.JPG")), "shirt.jpg");
});

// ── L4: dry-run placeholders ─────────────────────────────────────────────
test("a dry run treats items it would create as present for later checks; a real run never does", () => {
  const dry = makeDryRunPlan(true);
  dry.planned("collection", "qa1213-smart-bags");
  assert.equal(dry.placeholder("collection", "qa1213-smart-bags"), "dry-run:collection:qa1213-smart-bags");
  assert.equal(dry.placeholder("collection", "other"), null);
  assert.equal(dry.placeholder("product", "qa1213-smart-bags"), null);
  const real = makeDryRunPlan(false);
  real.planned("collection", "x");
  assert.equal(real.placeholder("collection", "x"), null);
});

// ── L5: unchanged sync ───────────────────────────────────────────────────
test("an item whose sent fields all match is unchanged; any difference or unknown field updates", () => {
  const want = {
    id: "gid://shopify/Product/1",
    title: "Bag",
    handle: "bag",
    descriptionHtml: "<p>Hi</p>",
    vendor: "V",
    productType: "",
    category: "gid://shopify/TaxonomyCategory/aa",
    tags: ["b", "a"],
    status: "ACTIVE",
    templateSuffix: null,
    requiresSellingPlan: false,
    seo: undefined,
    metafields: [{ namespace: "custom", key: "spec", type: "json", value: '{"a":1,"b":2}' }],
  };
  const have = {
    title: "Bag",
    handle: "bag",
    descriptionHtml: "<p>Hi</p>",
    vendor: "V",
    productType: null,
    category: "gid://shopify/TaxonomyCategory/aa",
    tags: ["a", "b"],
    status: "ACTIVE",
    templateSuffix: "",
    requiresSellingPlan: false,
    seo: { title: "x", description: null },
    metafields: [{ namespace: "custom", key: "spec", type: "json", value: '{"b":2,"a":1}' }],
  };
  assert.equal(inputUnchanged(want, have, PRODUCT_FIELDS), true);
  assert.equal(inputUnchanged({ ...want, title: "Bag 2" }, have, PRODUCT_FIELDS), false);
  // text and HTML compare exactly (not trimmed)
  assert.equal(inputUnchanged(want, { ...have, descriptionHtml: "<p>Hi</p>\n" }, PRODUCT_FIELDS), false);
  assert.equal(inputUnchanged(want, { ...have, vendor: "V " }, PRODUCT_FIELDS), false);
  assert.equal(inputUnchanged({ ...want, tags: ["a"] }, have, PRODUCT_FIELDS), false);
  assert.equal(inputUnchanged({ ...want, seo: { title: "y" } }, have, PRODUCT_FIELDS), false);
  // a metafield missing here, or another value: changed
  assert.equal(inputUnchanged(want, { ...have, metafields: [] }, PRODUCT_FIELDS), false);
  assert.equal(
    inputUnchanged({ ...want, metafields: [{ namespace: "custom", key: "spec", type: "json", value: '{"a":2}' }] }, have, PRODUCT_FIELDS),
    false,
  );
  // a field this check doesn't know (collection image to send): changed
  assert.equal(inputUnchanged({ title: "C", image: { src: "x" } }, { title: "C" }, COLLECTION_FIELDS), false);
  // nothing readable: changed
  assert.equal(inputUnchanged(want, null, PRODUCT_FIELDS), false);
  assert.equal(sameMetafieldValue("5", "5", "number_integer"), true);
  assert.equal(sameMetafieldValue("5", "6", "number_integer"), false);
  // JSON comparison only for JSON-valued types
  assert.equal(sameMetafieldValue('{"a":1,"b":2}', '{"b":2,"a":1}', "json"), true);
  assert.equal(sameMetafieldValue('["x","y"]', '[ "x", "y" ]', "list.single_line_text_field"), true);
  assert.equal(sameMetafieldValue('{"amount":"5.00","currency_code":"USD"}', '{"currency_code":"USD","amount":"5.00"}', "money"), true);
  assert.equal(sameMetafieldValue('{"a":1,"b":2}', '{"b":2,"a":1}', "single_line_text_field"), false);
  assert.equal(sameMetafieldValue("hello", "hello ", "multi_line_text_field"), false);
});

test("an article compares its publish date as a time and its author by name", () => {
  const want = { title: "A", isPublished: true, publishDate: "2026-12-01T10:00:00Z", author: { name: "Zed" }, tags: [] };
  const have = { title: "A", isPublished: true, publishDate: "2026-12-01T10:00:00.000Z", author: { name: "Zed" }, tags: [] };
  assert.equal(inputUnchanged(want, have, ARTICLE_FIELDS), true);
  assert.equal(inputUnchanged(want, { ...have, publishDate: "2026-12-02T10:00:00Z" }, ARTICLE_FIELDS), false);
  assert.equal(inputUnchanged(want, { ...have, isPublished: false }, ARTICLE_FIELDS), false);
});

// ── L6: CSV report of an Undo run ────────────────────────────────────────
test("Undo lines are reported as removed / not removed with their data type", () => {
  const rows = reportRows(
    [
      "[12:42:32] Removing 3 item(s) this run created…",
      "[12:42:33] ✓ Removed UrlRedirect 626643534072",
      "[12:42:34] ✓ Removed DiscountCodeNode 1593862029560",
      "[12:42:35] ✕ Kept Segment 1185672265976 — still used by 1 discount",
      "[12:42:36] ✓ Removed GiftCard 77",
      "[12:42:36]   ⚠ GiftCard 77: its note still marks it as a copy",
      "[12:42:37] ✓ Removed Article 671113838840",
    ],
    new Date("2026-12-13T12:42:30Z"),
  );
  assert.deepEqual(
    rows.map((r) => [r[1], r[2]]),
    [
      ["", "info"],
      ["redirects", "removed"],
      ["discounts", "removed"],
      ["discounts", "not removed"],
      ["giftcards", "removed"],
      ["giftcards", "warning"],
      ["blogposts", "removed"],
    ],
  );
  assert.equal(rows[1][0], "2026-12-13T12:42:33Z");
});

test("run lines keep their section and marks; a dry run's other changes aren't called creates", () => {
  const rows = reportRows(
    [
      "[11:00:00] ── PRODUCTS ──",
      "[11:00:01] ✓ Created: Bag (2 variants)",
      "[11:00:02] ↪︎ Skipped (unchanged): Bag",
      "[11:00:03]   • Would add 2 missing media to Bag",
      "[11:00:04] • Would create: Shoe",
      "[11:00:05] ✓ Removed Product 5",
    ],
    new Date("2026-12-13T11:00:00Z"),
  );
  assert.deepEqual(
    rows.map((r) => [r[1], r[2]]),
    [
      ["products", "created"],
      ["products", "skipped"],
      ["products", "would change"],
      ["products", "would create"],
      // inside a run's section a ✓ line is a run line, not an Undo line
      ["products", "created"],
    ],
  );
});

test("a collection or article image copied with a Shopify suffix isn't sent again", async () => {
  const { sameImageFile, collectionImageNeeded } = await import("../app/lib/backup-core.js");
  const src = `https://cdn.shopify.com/s/files/1/1/files/4_${U1}.png?v=1`;
  const copy = `https://cdn.shopify.com/s/files/1/2/files/4_${U1}_${U2}.png?v=9`;
  assert.equal(sameImageFile(src, copy), true);
  assert.equal(sameImageFile(src, "https://cdn.shopify.com/s/files/1/2/files/5.png"), false);
  // a replaced image with the same base name is a different image (no loose match)
  const banner = `https://cdn.shopify.com/s/files/1/1/files/banner_${U1}.png`;
  const plain = "https://cdn.shopify.com/s/files/1/2/files/banner.png";
  assert.equal(sameImageFile(banner, plain), false);
  assert.equal(collectionImageNeeded({ src: banner, altText: "" }, { url: plain, altText: "" }), true);
  assert.equal(sameImageFile(`https://c/x/banner_${U1}.png`, `https://c/y/banner_${U3}.png`), false);
  assert.equal(sameImageFile("https://c/x/banner.png", `https://c/y/banner_${U2}.png`), true);
  assert.equal(sameImageFile("https://c/x/banner.png", `https://c/y/banner_${U2}_${U3}.png`), false);
  assert.equal(collectionImageNeeded({ src, altText: "" }, { url: copy, altText: "" }), false);
});

test("strict file names: the same name or one added suffix only", () => {
  assert.equal(sameFileName(`4_${U1}.png`, `4_${U1}_${U2}.png`), true);
  assert.equal(sameFileName("a.png", "a.png"), true);
  assert.equal(sameFileName(`banner_${U1}.png`, "banner.png"), false);
  assert.equal(sameFileName("", ""), false);
});

test("a repeating warning is said once a day per key", () => {
  const warn = makeWarnOnce(1000, 2);
  assert.equal(warn("p|1", 0), true);
  assert.equal(warn("p|1", 500), false);
  assert.equal(warn("p|2", 500), true);
  assert.equal(warn("p|1", 1500), true);
  // capped: the oldest key is forgotten
  warn("p|3", 1600);
  assert.equal(warn("p|2", 1700), true);
});
