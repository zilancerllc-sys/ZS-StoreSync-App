// M4 + failing backups: what the merchant is mailed about.
import test from "node:test";
import assert from "node:assert/strict";
import { load, stub } from "./helpers/engine-harness.mjs";
import { memoryDb } from "./helpers/memory-db.mjs";

const jobs = await load("jobs.server.js");
const SB = await load("store-backup.server.js");
const mails = [];
globalThis.fetch = async (_, { body }) => { mails.push(JSON.parse(body)); return { ok: true }; };
test.beforeEach(() => { mails.length = 0; process.env.RESEND_API_KEY = "test"; });
test.after(() => { delete process.env.RESEND_API_KEY; });

function run(job) {
  stub.db = memoryDb({
    syncSchedule: { rows: [{ id: "s", notify: true, notifyEmail: "jo@example.com", lastProblemMailAt: null }] },
    migrationJob: { rows: [{ id: "j", shop: "a.myshopify.com", sourceShop: "b.myshopify.com", status: "partial", createdCount: 0, updatedCount: 4, skippedCount: 0, failedCount: 0, ...job }] },
  });
}

test("a scheduled sync that created nothing but failed on items is mailed, at most every three days", async () => {
  run({ failedCount: 3 });
  await jobs.notifyIfScheduled("s", "j");
  await jobs.notifyIfScheduled("s", "j");
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /3 items could not be copied/);
  stub.db.tables.syncSchedule[0].lastProblemMailAt = new Date(Date.now() - 4 * 864e5);
  await jobs.notifyIfScheduled("s", "j");
  assert.equal(mails.length, 2);
});
test("a scheduled sync with nothing new stays silent", async () => {
  run({ status: "completed" });
  await jobs.notifyIfScheduled("s", "j");
  assert.equal(mails.length, 0);
});

const ago = (h) => new Date(Date.now() - h * 3600e3);
function backup(row) {
  stub.db = memoryDb({
    storeBackup: { rows: [{ id: "x", shop: "a.myshopify.com", enabled: true, purgeAfter: null, lastStatus: "failed", lastError: "bulk query refused", lastOkAt: ago(50), createdAt: ago(900), alertEmail: "jo@example.com", lastFailAlertAt: null, ...row }] },
    subscription: { rows: [{ id: "s", shop: "a.myshopify.com", plan: "starter", status: "active" }] },
    merchantContact: {},
  });
}
test("backups that keep failing are mailed once, and again after three days", async () => {
  backup();
  await SB.alertFailingBackups();
  await SB.alertFailingBackups();
  assert.equal(mails.length, 1);
  assert.match(mails[0].html, /bulk query refused/);
  await SB.alertFailingBackups(new Date(Date.now() + 73 * 3600e3));
  assert.equal(mails.length, 2);
});
test("one failed backup after a good one isn't mailed", async () => {
  backup({ lastOkAt: ago(25) });
  await SB.alertFailingBackups();
  assert.equal(mails.length, 0);
});
test("60 stores without an address don't keep the one after them from being told", async () => {
  backup();
  const rows = stub.db.tables.storeBackup;
  for (let i = 0; i < 60; i++) rows.unshift({ ...rows.at(-1), id: `n${i}`, shop: `a${i}.myshopify.com`, alertEmail: null });
  rows.at(-1).shop = "z.myshopify.com";
  stub.db.tables.subscription.push({ id: "z", shop: "z.myshopify.com", plan: "starter", status: "active" });
  for (let i = 0; i < 3; i++) await SB.alertFailingBackups();
  assert.deepEqual(mails.map((m) => /z\.myshopify/.test(m.subject)), [true]);
});
