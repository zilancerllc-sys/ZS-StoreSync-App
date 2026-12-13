import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MEDIA_LIMITS,
  mediaKey,
  mediaNameKey,
  pickUploadSource,
  missingMedia,
  variantMediaPlan,
} from "../app/lib/media-plan.js";

const img = (name, id) => ({ id, mediaContentType: "IMAGE", image: { url: `https://cdn.shopify.com/s/files/1/2/files/${name}?v=1` } });

test("media keys: file name, ignoring Shopify's duplicate suffix", () => {
  assert.equal(mediaKey(img("Shirt.jpg")), "shirt.jpg");
  assert.equal(mediaNameKey("shirt_0a1b2c3d-1111-2222-3333-444455556666.jpg"), "shirt.jpg");
  assert.equal(mediaKey({ mediaContentType: "EXTERNAL_VIDEO", originUrl: "https://youtu.be/x" }), "ext:https://youtu.be/x");
  assert.equal(mediaKey({ mediaContentType: "VIDEO", filename: "Promo.mp4" }), "promo.mp4");
  assert.equal(mediaKey(null), null);
});

test("upload source: original first, else largest fitting rendition, else a reason", () => {
  const v = {
    mediaContentType: "VIDEO",
    filename: "promo.mov",
    originalSource: { url: "https://o/promo.mov", fileSize: 2 * MEDIA_LIMITS.VIDEO, mimeType: "video/quicktime" },
    sources: [
      { url: "https://s/480.mp4", fileSize: 10, format: "mp4", mimeType: "video/mp4" },
      { url: "https://s/1080.mp4", fileSize: 50, format: "mp4", mimeType: "video/mp4" },
      { url: "https://s/x.m3u8", fileSize: 1, format: "m3u8", mimeType: "application/x-mpegURL" },
    ],
  };
  const pick = pickUploadSource(v);
  assert.equal(pick.url, "https://s/1080.mp4");
  assert.equal(pick.resource, "VIDEO");
  assert.equal(pick.filename, "promo.mov");
  const ok = pickUploadSource({ ...v, originalSource: { url: "https://o/promo.mov", fileSize: 99, mimeType: "video/quicktime" } });
  assert.equal(ok.url, "https://o/promo.mov");
  const model = pickUploadSource({ mediaContentType: "MODEL_3D", filename: "chair.glb", sources: [{ url: "https://m/chair.glb", filesize: 5, format: "glb", mimeType: "model/gltf-binary" }] });
  assert.equal(model.resource, "MODEL_3D");
  const big = pickUploadSource({ mediaContentType: "MODEL_3D", sources: [{ url: "u", filesize: MEDIA_LIMITS.MODEL_3D + 1, format: "glb" }] });
  assert.match(big.skip, /500 MB/);
  assert.equal(pickUploadSource({ mediaContentType: "VIDEO", sources: [] }).skip, "no downloadable file");
});

test("missing media compares by file name and never duplicates", () => {
  const source = [img("a.jpg"), img("b.jpg"), img("b.jpg"), { mediaContentType: "VIDEO", filename: "v.mp4" }];
  const target = [img("a_0a1b2c3d-1111-2222-3333-444455556666.jpg")];
  const out = missingMedia(source, target);
  assert.deepEqual(out.map(mediaKey), ["b.jpg", "v.mp4"]);
  assert.deepEqual(missingMedia(source, source), []);
});

test("variant media plan: matched by SKU, else options; keeps existing images", () => {
  const sourceVariants = [
    { sku: "S-RED", selectedOptions: [{ name: "Color", value: "Red" }], imageKey: "red.jpg" },
    { sku: "", selectedOptions: [{ name: "Color", value: "Blue" }], imageKey: "blue.jpg" },
    { sku: "S-GRN", selectedOptions: [{ name: "Color", value: "Green" }], imageKey: "green.jpg" },
    { sku: "S-BLK", selectedOptions: [{ name: "Color", value: "Black" }], imageKey: "nothere.jpg" },
    { sku: "S-WHT", selectedOptions: [{ name: "Color", value: "White" }], imageKey: null },
  ];
  const targetVariants = [
    { id: "v1", sku: "S-RED", selectedOptions: [{ name: "Color", value: "Rot" }] },
    { id: "v2", sku: "", selectedOptions: [{ name: "Color", value: "Blue" }] },
    { id: "v3", sku: "S-GRN", selectedOptions: [{ name: "Color", value: "Green" }], hasMedia: true },
    { id: "v4", sku: "S-BLK", selectedOptions: [{ name: "Color", value: "Black" }] },
  ];
  const targetMedia = [
    { id: "m1", key: "red.jpg" },
    { id: "m2", key: "blue.jpg" },
    { id: "m3", key: "green.jpg" },
  ];
  assert.deepEqual(variantMediaPlan(sourceVariants, targetVariants, targetMedia), [
    { variantId: "v1", mediaIds: ["m1"] },
    { variantId: "v2", mediaIds: ["m2"] },
  ]);
  assert.deepEqual(variantMediaPlan(sourceVariants, targetVariants, []), []);
});
