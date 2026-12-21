import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const jobs = read("app/jobs.server.js");
const schedules = read("app/schedules.server.js");
const connection = read("app/connection.server.js");

test("the ticker sweeps dead running jobs for every shop", () => {
  const fn = jobs.slice(jobs.indexOf("export async function failAllStaleJobs"), jobs.indexOf("export function startJobHeartbeat"));
  assert.match(fn, /status: "running", updatedAt: \{ lt: new Date\(Date\.now\(\) - STALE_MS\) \}/);
  assert.match(fn, /distinct: \["shop"\]/);
  assert.match(fn, /await failStaleJobs\(shop\)/);
  assert.match(schedules, /import \{ startMigrationJob, failAllStaleJobs \} from "\.\/jobs\.server";/);
  const ticker = schedules.slice(schedules.indexOf("export function startScheduleTicker"));
  assert.match(ticker, /failAllStaleJobs\(\)\.catch\(/);
});

test("revoking a source pairing does not stop the owner's undo or restore", () => {
  const fn = connection.slice(connection.indexOf("export function revokeSourcePairingsOps"));
  const cancel = fn.slice(fn.indexOf("db.migrationJob.updateMany"), fn.indexOf("cancelRequested: true"));
  assert.match(cancel, /mode: \{ notIn: \["undo", "restore"\] \}/);
});
