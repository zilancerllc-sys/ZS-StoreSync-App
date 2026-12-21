import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sameDraftLines } from "../app/lib/draft-match.js";

const conn = (...qs) => ({ edges: qs.map((quantity) => ({ node: { quantity } })) });

test("sameDraftLines: same quantities in any order match", () => {
  assert.equal(sameDraftLines(conn(1, 3, 2), conn(2, 1, 3)), true);
});

test("sameDraftLines: different lines or no lines don't match", () => {
  assert.equal(sameDraftLines(conn(1, 2), conn(1, 3)), false);
  assert.equal(sameDraftLines(conn(1, 2), conn(1, 2, 1)), false);
  assert.equal(sameDraftLines(conn(1), undefined), false);
  assert.equal(sameDraftLines(undefined, undefined), false);
});

const src = readFileSync(new URL("../app/migrator.server.js", import.meta.url), "utf8");

test("RUN_ORDER: discounts run after markets, customers and b2b, before orders", () => {
  const block = src.slice(src.indexOf("const RUN_ORDER = ["));
  const list = block.slice(0, block.indexOf("];"));
  const at = (t) => list.indexOf(`"${t}"`);
  for (const t of ["markets", "customers", "b2b"]) assert.ok(at("discounts") > at(t), t);
  assert.ok(at("discounts") < at("orders"));
  assert.equal(list.split('"discounts"').length, 2);
});

test("article create always sends an author", () => {
  assert.match(src, /if \(!article\.author\) article\.author = \{ name: "Staff" \};/);
});
