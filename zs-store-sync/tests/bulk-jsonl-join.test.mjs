import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forEachGrouped } from "../app/lib/bulk-jsonl-join.js";
import { createProductAssembler, createBarcodeIndex, createCollectionIndex, createStockIndex } from "../app/lib/store-backup-core.js";

const tmpFile = (lines, sep = "\n") => {
  const f = path.join(os.tmpdir(), `zs-join-test-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join(sep) + sep);
  return f;
};
const P = (n) => `gid://shopify/Product/${n}`;
const V = (n) => `gid://shopify/ProductVariant/${n}`;

// Product A and B first, then A's children, then B's, then A's variant
// metafield before its variant line: the order bulk output may give without
// groupObjects.
const outOfOrder = [
  { id: P(1), handle: "a", title: "A" },
  { id: P(2), handle: "b", title: "B ünïcode" },
  { id: "gid://shopify/Metafield/91", namespace: "x", key: "y", value: "1", __parentId: V(11) },
  { id: V(11), title: "A1", __parentId: P(1) },
  { id: "gid://shopify/MediaImage/51", __parentId: P(1) },
  { id: V(21), title: "B1", __parentId: P(2) },
  { id: "gid://shopify/Metafield/81", namespace: "p", key: "q", value: "2", __parentId: P(1) },
  { id: V(12), title: "A2", __parentId: P(1) },
];

test("forEachGrouped: out-of-order lines reach the product assembler grouped", async () => {
  const f = tmpFile(outOfOrder);
  try {
    const out = [];
    const asm = createProductAssembler(async (p) => out.push(p));
    const r = await forEachGrouped(f, (o) => asm.push(o));
    const { count, orphans } = await asm.end();
    assert.equal(r.objects, outOfOrder.length);
    assert.equal(r.orphans, 0);
    assert.equal(orphans, 0);
    assert.equal(count, 2);
    const a = out.find((p) => p.id === P(1));
    const b = out.find((p) => p.id === P(2));
    assert.deepEqual(a.variants.map((v) => v.id), [V(11), V(12)]);
    assert.equal(a.variants[0].metafields.length, 1);
    assert.equal(a.media.length, 1);
    assert.equal(a.metafields.length, 1);
    assert.deepEqual(b.variants.map((v) => v.id), [V(21)]);
    assert.equal(b.title, "B ünïcode");
  } finally {
    fs.unlinkSync(f);
  }
});

test("forEachGrouped: CRLF lines, children first, and orphans counted", async () => {
  const lines = [
    { id: V(12), title: "A2", __parentId: P(1) },
    { id: "gid://shopify/Metafield/99", __parentId: V(999) },
    { id: P(1), handle: "a" },
    { id: V(31), __parentId: P(3) },
  ];
  const f = tmpFile(lines, "\r\n");
  try {
    const seen = [];
    const r = await forEachGrouped(f, (o) => seen.push(o.id));
    assert.deepEqual(seen, [P(1), V(12)]);
    assert.equal(r.objects, 4);
    assert.equal(r.orphans, 2);
  } finally {
    fs.unlinkSync(f);
  }
});

test("forEachGrouped: barcode, collection and stock indexes join out-of-order children", async () => {
  const bc = tmpFile([
    { id: V(1) },
    { id: V(2) },
    { value: "111", type: null, __parentId: V(1) },
    { value: "222", type: "UPC", __parentId: V(2) },
    { value: "112", type: null, __parentId: V(1) },
  ]);
  const cl = tmpFile([
    { id: P(5), __parentId: "gid://shopify/Collection/7" },
    { id: "gid://shopify/Collection/7", handle: "c", title: "C" },
  ]);
  const st = tmpFile([
    { location: { id: "gid://shopify/Location/1" }, quantities: [{ name: "available", quantity: 4 }], __parentId: "gid://shopify/InventoryItem/1" },
    { id: "gid://shopify/InventoryItem/1", tracked: true, variant: { id: V(1), product: { id: P(1) } } },
  ]);
  try {
    const b = createBarcodeIndex();
    await forEachGrouped(bc, (o) => b.push(o));
    assert.equal(b.end().orphans, 0);
    assert.deepEqual(b.byVariant.get(V(1)), [
      { value: "111", type: null },
      { value: "112", type: null },
    ]);
    assert.deepEqual(b.byVariant.get(V(2)), [{ value: "222", type: "UPC" }]);

    const c = createCollectionIndex();
    await forEachGrouped(cl, (o) => c.push(o));
    assert.deepEqual(c.byProduct.get(P(5)), [{ id: "gid://shopify/Collection/7", handle: "c", title: "C" }]);

    const s = createStockIndex();
    await forEachGrouped(st, (o) => s.push(o));
    assert.deepEqual(s.sheet, { [P(1)]: { [V(1)]: { "gid://shopify/Location/1": 4 } } });
  } finally {
    for (const f of [bc, cl, st]) fs.unlinkSync(f);
  }
});

test("forEachGrouped: lines split across read chunks keep their byte positions", async () => {
  const lines = [];
  for (let i = 1; i <= 400; i++) lines.push({ id: P(i), handle: `h${i}`, body: "é".repeat(300) });
  for (let i = 400; i >= 1; i--) lines.push({ id: V(i), __parentId: P(i), pad: "x".repeat(i % 7 ? 50 : 70000) });
  const f = tmpFile(lines);
  try {
    const out = [];
    const asm = createProductAssembler(async (p) => out.push(p));
    const r = await forEachGrouped(f, (o) => asm.push(o));
    const { count, orphans } = await asm.end();
    assert.equal(r.orphans + orphans, 0);
    assert.equal(count, 400);
    for (const p of out) {
      assert.equal(p.variants.length, 1);
      assert.equal(p.variants[0].id, V(Number(p.id.split("/").pop())));
    }
  } finally {
    fs.unlinkSync(f);
  }
});
