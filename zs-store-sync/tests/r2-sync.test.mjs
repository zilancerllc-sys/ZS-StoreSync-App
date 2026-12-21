import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { instantSyncRequeueRows } from "../app/lib/instant-sync-requeue.js";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const jobs = read("app/jobs.server.js");
const instant = read("app/instant-sync.server.js");
const schema = read("prisma/schema.prisma");

test("instant-sync ids are kept on the job row and requeued for a run that died", () => {
  assert.match(schema, /instantSyncIds\s+String\?\s+@db\.Text/);
  assert.match(jobs, /instantSyncIds:\s*\n?\s*instantSync && productFilter\?\.ids\?\.length/);
  const stale = jobs.slice(jobs.indexOf("export async function failStaleJobs"), jobs.indexOf("export function startJobHeartbeat"));
  assert.match(stale, /requeueInstantSync\(/);
  assert.match(stale, /notifyIfScheduled\(job\.scheduleId, job\.id\)/);
  assert.match(stale, /lastError:/);
  // only the machine whose conditional update matched does the follow-ups
  assert.match(stale, /if \(marked\.count !== 1\) continue;/);
});

test("ids stored as JSON on the row requeue like the in-memory filter", () => {
  const ids = JSON.parse(JSON.stringify(["11", "22"]));
  const rows = instantSyncRequeueRows(
    { instantSync: true, mode: "sync", scheduleId: null, shop: "o", sourceShop: "s", productFilter: { ids } },
    1,
  );
  assert.deepEqual(rows.map((r) => r.productId), ["11", "22"]);
});

test("drainPair runs and puts back only the rows its delete claimed", () => {
  assert.match(instant, /DELETE FROM "PendingProductSync" WHERE id = ANY\(.*::text\[\]\) RETURNING id/);
  assert.match(instant, /const rows = found\.filter\(\(r\) => claimedIds\.has\(r\.id\)\);\s*\n\s*if \(!rows\.length\) return "none";/);
});
