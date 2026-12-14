import { test } from "node:test";
import assert from "node:assert/strict";
import { sameMetafieldValue, isJsonMetafieldType } from "../app/lib/sync-unchanged.js";
import { ownerUninstallOps, UNINSTALLED_LIVE_SUMMARY, UNINSTALLED_SCHEDULE_REASON } from "../app/lib/uninstall-ops.js";

test("measurement, rating and link metafields compare as JSON, keys in any order", () => {
  for (const type of ["dimension", "volume", "weight", "rating", "link", "list.weight", "list.link"]) {
    assert.equal(isJsonMetafieldType(type), true, type);
  }
  assert.equal(sameMetafieldValue('{"value":2.5,"unit":"KILOGRAMS"}', '{"unit":"KILOGRAMS","value":2.5}', "weight"), true);
  assert.equal(sameMetafieldValue('{"value":10,"unit":"CENTIMETERS"}', '{"unit":"CENTIMETERS","value":10}', "dimension"), true);
  assert.equal(sameMetafieldValue('{"value":1,"unit":"LITERS"}', '{"unit":"LITERS","value":1}', "volume"), true);
  assert.equal(
    sameMetafieldValue('{"value":"4.5","scale_min":"1.0","scale_max":"5.0"}', '{"scale_max":"5.0","scale_min":"1.0","value":"4.5"}', "rating"),
    true,
  );
  assert.equal(sameMetafieldValue('{"text":"Shop","url":"https://x.test"}', '{"url":"https://x.test","text":"Shop"}', "link"), true);
  // a real difference still counts
  assert.equal(sameMetafieldValue('{"value":2.5,"unit":"KILOGRAMS"}', '{"unit":"KILOGRAMS","value":3}', "weight"), false);
  // plain text types still compare as the exact string
  assert.equal(isJsonMetafieldType("single_line_text_field"), false);
  assert.equal(isJsonMetafieldType("url"), false);
});

function fakeDb() {
  const calls = [];
  const model = (name) =>
    new Proxy({}, { get: (_, op) => (args) => (calls.push({ model: name, op, args }), { model: name, op, args }) });
  return { calls, db: new Proxy({}, { get: (_, name) => model(name) }) };
}

test("uninstall turns off the store's own schedules, instant sync and live stock sync", () => {
  const { db, calls } = fakeDb();
  const ops = ownerUninstallOps(db, "a.myshopify.com");
  assert.equal(ops.length, calls.length);
  const find = (model, op) => calls.find((c) => c.model === model && c.op === op);

  const sched = find("syncSchedule", "updateMany");
  assert.deepEqual(sched.args.where, { ownerShop: "a.myshopify.com", enabled: true });
  assert.deepEqual(sched.args.data, { enabled: false, lastError: UNINSTALLED_SCHEDULE_REASON });

  const conn = find("storeConnection", "updateMany");
  assert.equal(conn.args.where.ownerShop, "a.myshopify.com");
  assert.deepEqual(conn.args.data, { instantSync: false });

  const live = find("liveInventorySync", "updateMany");
  assert.deepEqual(live.args.where, { ownerShop: "a.myshopify.com", enabled: true });
  assert.deepEqual(live.args.data, { enabled: false, lastSummary: "Turned off — the app was uninstalled." });
  assert.equal(UNINSTALLED_LIVE_SUMMARY, "Turned off — the app was uninstalled.");

  assert.deepEqual(find("pendingProductSync", "deleteMany").args.where, { ownerShop: "a.myshopify.com" });
  assert.deepEqual(find("pendingInventorySync", "deleteMany").args.where, { ownerShop: "a.myshopify.com" });
  // only this store's own side: never another store's rows
  for (const c of calls) assert.equal(c.args.where.ownerShop, "a.myshopify.com");
});

test("the uninstall summary is translated in every language file", async () => {
  const fs = await import("node:fs");
  for (const l of ["de", "es", "fr", "it", "ja", "pt-BR"]) {
    const j = JSON.parse(fs.readFileSync(new URL(`../app/i18n/${l}.json`, import.meta.url), "utf8"));
    assert.ok(j[UNINSTALLED_LIVE_SUMMARY], l);
  }
});
