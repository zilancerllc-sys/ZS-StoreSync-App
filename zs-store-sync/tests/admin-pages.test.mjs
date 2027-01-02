// The admin pages' own rules: what blocks, what asks first, what is said, and
// that every text can be read and translated.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as ui from "../app/lib/admin-ui.js";
import * as review from "../app/lib/review-ask.js";
import * as guards from "../app/lib/inventory-guards.js";
import * as prices from "../app/lib/price-rules.js";
import { BACKUP_PLANS, PURGE_GRACE_DAYS } from "../app/lib/store-backup-core.js";

const read = (p) => fs.readFileSync(new URL(`../app/${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const routes = fs
  .readdirSync(new URL("../app/routes", import.meta.url))
  .filter((f) => /^app\..*\.jsx$/.test(f));

test("setup bar: no 'connect a store' where no second store is needed", () => {
  for (const page of ["/app/backups", "/app/plan", "/app/settings"]) {
    assert.equal(ui.setupBarIrrelevant("no_source", page), true);
    assert.equal(ui.setupBarIrrelevant("run_failed", page), false);
  }
  assert.equal(ui.setupBarIrrelevant("no_source", "/app/migrate"), false);
});

test("a partial or stopped run is amber, never green", () => {
  assert.equal(ui.runTone("completed"), "ok");
  assert.equal(ui.runTone("partial"), "warn");
  assert.equal(ui.runTone("stopped"), "warn");
  assert.equal(ui.runTone("failed"), "err");
});

test("a run already going is picked up on its own page and named on the other", () => {
  assert.deepEqual(ui.runInProgress({ id: "a", mode: "sync" }, "sync"), { jobId: "a", other: null });
  assert.deepEqual(ui.runInProgress({ id: "a", mode: "sync" }, "migrate"), { jobId: null, other: "sync" });
  assert.deepEqual(ui.runInProgress(null, "sync"), { jobId: null, other: null });
});

test("a comparison belongs to the product it was made for", () => {
  const data = { versionId: "v1", preview: { rows: [] } };
  assert.equal(ui.previewForProduct(data, { versions: [{ id: "v2" }] }), null);
  assert.equal(ui.previewForProduct(data, { versions: [{ id: "v1" }] }).version.id, "v1");
  assert.equal(ui.previewForProduct({ preview: {} }, { versions: [{ id: "v1" }] }), null);
});

test("review card: after a clean run, one time", () => {
  const due = (x) => review.reviewCardDue({ lastRunStatus: "completed", ...x });
  assert.equal(due({}), true);
  assert.equal(due({ lastRunStatus: "partial" }), false);
  assert.equal(due({ lastRunStatus: null }), false);
  assert.equal(due({ cardClosed: true }), false);
  assert.equal(due({ promptDue: true }), false);
  assert.equal(due({ everReviewed: true }), false);
  assert.equal(due({ noAsk: true }), false);
});

test("review card: neutral words, no stars, nothing offered", () => {
  const src = read("routes/app._index.jsx");
  const card = src.slice(src.indexOf("function ReviewCard"), src.indexOf("// ─── Feedback rating modal"));
  assert.ok(card.length > 200);
  assert.doesNotMatch(card, /star|★|discount|free|gift/i);
  // private feedback must not lead to, or stand before, the public review
  const modal = src.slice(src.indexOf("function FeedbackModal"), src.indexOf("export default function"));
  assert.doesNotMatch(modal, /APP_STORE_REVIEW_URL|App Store/);
});

test("live stock limits: empty, zero, fractions and huge numbers are refused", () => {
  const e = (a, b) => guards.guardsFormError({ maxZeroPerBatch: a, maxUnitChange: b });
  assert.equal(e("20", "1000"), null);
  for (const bad of ["", "0", "-1", "1.5", "abc", "10001"]) assert.match(e(bad, "1000"), /1 to 10,000/);
  for (const bad of ["", "0", "1000001"]) assert.match(e("20", bad), /1 to 1,000,000/);
});

test("price rule: an empty amount is asked for, not saved as 'no change'", () => {
  assert.match(prices.priceRuleFormError({ adjust: "percent", amount: "" }), /how much/);
  assert.equal(prices.priceRuleFormError({ adjust: "percent", amount: "10" }), null);
  assert.equal(prices.priceRuleFormError({ adjust: "none", amount: "" }), null);
});

test("a lost connection never ends on a crash page", () => {
  for (const f of routes) {
    if (f === "app.stores.jsx") continue; // the owner's own page
    const src = read(`routes/${f}`);
    if (/export const action\b/.test(src)) assert.match(src, /export const clientAction = networkSafeAction/, f);
  }
});

test("no browser confirm() on the admin pages", () => {
  for (const f of routes) assert.doesNotMatch(read(`routes/${f}`), /(?:window\.|[^\w.])confirm\(\s*t?\(?"/, f);
});

test("destructive buttons go through the in-page confirm", () => {
  for (const f of ["app.backups.jsx", "app.plan.jsx", "app.settings.jsx", "app.migrate.jsx", "app.sync.jsx"]) {
    assert.match(read(`routes/${f}`), /<ConfirmPanel/, f);
  }
  const panel = read("components/ConfirmPanel.jsx");
  assert.ok(panel.indexOf("zs-cf-no\" disabled") < panel.indexOf("zs-cf-yes\" disabled"), "safe choice first");
});

test("plans page: no theme copy promise; backup facts come from the plan table", () => {
  const src = read("routes/app.plan.jsx");
  assert.doesNotMatch(src, /Theme copy/);
  const table = src.match(/STORE_BACKUP = (\{.*\});/)[1];
  for (const [plan, b] of Object.entries(BACKUP_PLANS)) {
    assert.match(table, new RegExp(`${plan}: \\{ n: ${b.maxProducts}\\b`), plan);
  }
  for (const m of src.matchAll(/deleted (\d+) days/g)) assert.equal(Number(m[1]), PURGE_GRACE_DAYS);
  assert.match(src, /deleted 7 days after the paid plan ends/);
  assert.doesNotMatch(read("routes/app.theme-guide.jsx"), /Copy the theme"|startMigrationJob/);
  assert.match(read("lib/manual-steps.js"), /Download the theme from the old store/);
});

test("Backups is in the sidebar and in the welcome", () => {
  assert.match(read("components/AppSidebar.jsx"), /to: "\/app\/backups"/);
  assert.match(read("components/SetupStatus.jsx"), /<Link to="\/app\/backups" onClick=\{closeWelcome\}/);
});

test("the setup bar knows whether the last run was a sync", () => {
  const src = read("lib/setup-status.server.js");
  assert.equal(src.split("mode: lastRun.mode").length - 1, 2);
  assert.match(src, /select: \{ id: true, mode: true/);
});

test("fonts load from the layout: an @import inside a page's <style> is ignored", () => {
  for (const f of routes) assert.doesNotMatch(read(`routes/${f}`), /@import url\(/, f);
  assert.match(read("routes/app.jsx"), /export const links/);
});

test("colours: text tokens reach 4.5:1 on every surface they are used on", () => {
  const css = read("routes/zs-styles.js");
  const hex = (name) => css.match(new RegExp(`--zs-${name}:\\s*(#[0-9A-Fa-f]{6})`))[1];
  const lum = (h) => {
    const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  for (const fg of ["muted", "clay-deep", "sage-deep"]) {
    for (const bg of ["white", "bg", "cream-soft"]) assert.ok(ratio(hex(fg), hex(bg)) >= 4.5, `${fg} on ${bg}: ${ratio(hex(fg), hex(bg)).toFixed(2)}`);
  }
  assert.ok(ratio("#FFFFFF", hex("clay")) >= 4.5, "white button text on clay");
});

test("every text on the admin pages is translated in all six languages", () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/i18n-extract.mjs", import.meta.url))], { encoding: "utf8" });
  assert.equal(out.match(/\.json: /g).length, 6);
  assert.deepEqual(out.split("\n").filter((l) => /missing:|[1-9]\d* placeholder mismatches/.test(l)), []);
});
