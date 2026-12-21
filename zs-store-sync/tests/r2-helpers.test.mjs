import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../app/migrator-more.server.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("Shipping: zones for an existing profile check quota right before each create", () => {
  const loop = src.slice(src.indexOf("for (const z of todo) {"), src.indexOf("const one = tg"));
  assert.match(loop, /if \(!ctx\.canCreate\(\)\) \{\n\s*ctx\.notCreated\(/);
});

test("B2B: a shared catalog already on the target is joined by title, not created again", () => {
  assert.match(src, /catalogs\(first: 100, after: \$cursor, type: COMPANY_LOCATION\)/);
  const b2b = src.slice(src.indexOf("export async function migrateB2B"));
  const i = b2b.indexOf("await targetCatalogId(cat.title)");
  assert.ok(i > 0 && i < b2b.indexOf("await copyCatalog(ctx, cat, { companyLocationIds"));
});
