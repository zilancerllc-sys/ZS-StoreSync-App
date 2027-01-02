// ═════════════════════════════════════════════════════════════════════════════
//  ZS Store Sync & Backup — background migration jobs
//
//  Migrations used to run inside the HTTP action, which hit the proxy's idle
//  timeout on any real store. Jobs now run detached from the request: the
//  action creates a MigrationJob row, kicks off the runner, and returns the
//  job id immediately. The client polls /app/jobs/:id for live status.
// ═════════════════════════════════════════════════════════════════════════════
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import { runMigration } from "./migrator.server";
import { consumeQuota, getUsage, filterAllowedTypes } from "./credits.server";
import { getVerifiedConnection } from "./connection.server";
import { backupWriter, purgeOldBackups } from "./backup.server";
import { parsePriceRule, ruleIsActive, describePriceRule } from "./lib/price-rules.js";
import { planHas } from "./lib/plan-features.js";
import { redactPII, redactCustomerFromLogs } from "./redact.server";
import { notifyScheduledRun, shouldNotifyForJob, onlyProblems } from "./notify.server";
import { productSearchQuery } from "./lib/product-filter";
import { refreshingAdmin } from "./lib/refreshing-admin.js";
import { logChunksToWrite, mergeLogTail, LOG_TRIMMED } from "./lib/log-chunks.js";
import { createdStamp, isCreatedForPairing } from "./lib/undo-gids.js";
import { productLinks } from "./lib/product-links.server.js";
import { mediaLinks } from "./lib/media-links.server.js";
import { addRow } from "./lib/run-progress.js";
import { instantSyncRequeueRows, REQUEUE_WINDOW_MS } from "./lib/instant-sync-requeue.js";

// A "running" job whose row hasn't been touched in this long is considered
// dead (machine stopped, deploy, crash). This keys off updatedAt, not
// startedAt: the runner heartbeats the row every HEARTBEAT_MS, so a genuinely
// long migration stays alive while an abandoned one is caught quickly. Keying
// off startedAt got this backwards — it declared healthy long runs dead at two
// hours, and left killed ones showing "running" for two hours.
const STALE_MS = 10 * 60 * 1000;

// How often the runner touches its row while it has nothing new to log.
const HEARTBEAT_MS = 30 * 1000;

// A run from before this server started can't be one of its own. After a few
// missed heartbeats it is dead: a merchant whose copy a restart cut off can
// start it again after two minutes instead of ten.
const BOOTED_AT = new Date(Date.now() - process.uptime() * 1000);
const ORPHAN_MS = 2 * 60 * 1000;
const isStale = () => ({
  status: "running",
  OR: [
    { updatedAt: { lt: new Date(Date.now() - STALE_MS) } },
    { createdAt: { lt: BOOTED_AT }, updatedAt: { lt: new Date(Date.now() - ORPHAN_MS) } },
  ],
});

// ─── Log serialization that can never produce invalid JSON ────────────────────
// The old code sliced the JSON string, which could cut mid-token and make the
// History page crash on JSON.parse. Trim the ARRAY until the JSON fits instead.
// Only the last lines can fit, so only those are turned into JSON: a run with
// 100,000 lines would otherwise build 10 MB of text every two seconds.
const LOG_TAIL_LINES = 5000;
export function safeLogsJson(logs) {
  let arr = logs.length > LOG_TAIL_LINES ? [LOG_TRIMMED, ...logs.slice(-LOG_TAIL_LINES)] : logs;
  let json = JSON.stringify(arr);
  while (json.length > 100000 && arr.length > 1) {
    arr = arr.slice(Math.ceil(arr.length / 4)); // drop the oldest quarter
    arr = [LOG_TRIMMED, ...arr];
    json = JSON.stringify(arr);
  }
  return json;
}

// ─── Full log for the CSV report ──────────────────────────────────────────────
// logJson is trimmed from the front once it passes ~100 KB, which cut the start
// of big runs out of the CSV. Every line is also kept in JobLogChunk rows of
// LOG_CHUNK_LINES (app/lib/log-chunks.js), written as the run goes.

// Every line of a run, oldest first: the chunk rows when the run has them,
// otherwise (older runs, undo/restore jobs) the possibly-trimmed logJson.
// Chunks that stop short of the end (the last chunk write failed) get the
// rest of the lines from logJson (lib/log-chunks.js mergeLogTail).
export async function readFullJobLog(job) {
  try {
    const chunks = await db.jobLogChunk.findMany({
      where: { jobId: job.id },
      orderBy: { seq: "asc" },
      select: { linesJson: true },
    });
    if (chunks.length) {
      return mergeLogTail(
        chunks.flatMap((c) => parseLogsJson(c.linesJson)),
        parseLogsJson(job.logJson),
      );
    }
  } catch {
    /* fall back to logJson */
  }
  return parseLogsJson(job.logJson);
}

// customers/redact: scrub one customer from the full-log chunks of these jobs,
// the same way their logJson is scrubbed. Returns how many chunks changed.
export async function redactCustomerFromLogChunks(jobIds, { tag, email }) {
  if (!jobIds?.length || (!tag && !email)) return 0;
  let changed = 0;
  // one chunk in memory at a time
  for (const jobId of jobIds) {
    const ids = await db.jobLogChunk.findMany({ where: { jobId }, select: { id: true } });
    for (const { id } of ids) {
      const c = await db.jobLogChunk.findUnique({ where: { id }, select: { linesJson: true } });
      const next = c && redactCustomerFromLogs(parseLogsJson(c.linesJson), { tag, email });
      if (!next) continue;
      await db.jobLogChunk.update({ where: { id }, data: { linesJson: JSON.stringify(next) } });
      changed++;
    }
  }
  return changed;
}

export function parseLogsJson(json) {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// ─── Housekeeping: mark dead "running" jobs as failed ─────────────────────────
// A run whose machine died never reaches runJob's catch block, so the
// follow-ups that block does (requeue instant-sync ids, tell the merchant
// about a scheduled run) happen here for each row this call marks failed.
// Each row is marked by its own conditional update, so when two machines
// look at once only the one whose update matched does the follow-ups.
export async function failStaleJobs(shop) {
  const staleWhere = { shop, ...isStale() };
  const stale = await db.migrationJob.findMany({
    where: staleWhere,
    select: {
      id: true, shop: true, sourceShop: true, mode: true, scheduleId: true, instantSyncIds: true,
      dataTypes: true, resumeJson: true, resumeCount: true, cancelRequested: true, createdAt: true,
    },
  });
  for (const job of stale) {
    // still going in this very process: only the database was away
    if (working.has(job.id)) continue;
    if (job.cancelRequested) {
      // Stop was pressed and nobody was left to hear it
      await db.migrationJob.updateMany({
        where: { ...staleWhere, id: job.id },
        data: { status: "stopped", finishedAt: new Date(), resumeJson: null },
      });
      await forgetProgress(job.id);
      continue;
    }
    if (canResume(job)) {
      // claimed like the "failed" below: one server takes it
      const mine = await db.migrationJob.updateMany({
        where: { ...staleWhere, id: job.id, resumeCount: job.resumeCount },
        data: { resumeCount: job.resumeCount + 1, status: "running" },
      });
      if (mine.count === 1) resumeJob({ ...job, resumeCount: job.resumeCount + 1 });
      continue;
    }
    const marked = await db.migrationJob.updateMany({
      where: { ...staleWhere, id: job.id },
      data: {
        status: "failed",
        error:
          "Interrupted — the job did not finish (server restarted mid-run). " +
          "Run it again: items that were already created will be skipped.",
        finishedAt: new Date(),
        resumeJson: null,
      },
    });
    if (marked.count !== 1) continue;
    await forgetProgress(job.id);
    if (job.instantSyncIds) {
      await requeueInstantSync({
        jobId: job.id,
        shop,
        sourceShop: job.sourceShop,
        mode: job.mode,
        scheduleId: job.scheduleId,
        productFilter: { ids: parseLogsJson(job.instantSyncIds) },
        instantSync: true,
      });
    }
    if (job.scheduleId) {
      await db.syncSchedule
        .updateMany({
          where: { id: job.scheduleId },
          data: { lastError: "The last scheduled run was interrupted (server restarted mid-run) and did not finish." },
        })
        .catch((err) => console.error("[schedules] lastError update failed:", err?.message || err));
      await notifyIfScheduled(job.scheduleId, job.id);
    }
  }
}

// ─── Going on after a restart ─────────────────────────────────────────────────
// A copy or sync that a deploy or crash cut off goes on in the same row, with
// what it was started with, behind the last item it finished (JobProgress,
// lib/run-progress.js). At most RESUME_MAX times, so a run that itself brings
// the server down ends as failed. Not for undo, restore and preview runs, nor
// instant syncs (their ids are requeued).
const RESUME_MAX = 2;
// what only a run that goes on needs, and can hold the source store's content
const forgetProgress = async (jobId) => {
  try {
    await db.jobProgress.deleteMany({ where: { jobId } });
  } catch {
    /* goes with the run itself */
  }
};
async function readProgress(jobId) {
  const all = {};
  for (let seq = 0; ; ) {
    const rows = await db.jobProgress.findMany({
      where: { jobId, seq: { gte: seq } }, orderBy: { seq: "asc" }, take: 2000, select: { seq: true, dataJson: true },
    });
    for (const r of rows || []) addRow(all, JSON.parse(r.dataJson));
    if (rows?.length) seq = rows.at(-1).seq + 1;
    if (!(rows?.length >= 2000)) return { all, seq };
  }
}
// the runs this process is working on
const working = new Set();
const canResume = (job) =>
  ["migrate", "sync"].includes(job.mode) && !!job.resumeJson && !job.instantSyncIds && (job.resumeCount || 0) < RESUME_MAX;

async function resumeJob(job) {
  const { shop, sourceShop, scheduleId, mode } = job;
  working.add(job.id);
  try {
    const { productFilter = null, options = {} } = JSON.parse(job.resumeJson);
    // everything the start checked can have changed since
    if (!(await getVerifiedConnection(shop, sourceShop))) throw new Error("This store pairing was removed while the run was interrupted.");
    const { allowed } = await filterAllowedTypes(shop, (job.dataTypes || "").split(",").filter(Boolean));
    if (!allowed.length) throw new Error("Your plan no longer includes these data types.");
    const usage = await getUsage(shop);
    const limits = Object.fromEntries(
      allowed.map((t) => [t, usage.allowsOverage ? Infinity : Math.max((usage.limits[t] || 0) - (usage.usage[t] || 0), 0)]),
    );
    const progress = await readProgress(job.id);
    const [chunks, last, row, made] = await Promise.all([
      db.jobLogChunk.findMany({ where: { jobId: job.id }, orderBy: { seq: "asc" }, select: { linesJson: true } }),
      db.jobLogChunk.findFirst({ where: { jobId: job.id }, orderBy: { seq: "desc" }, select: { seq: true } }),
      db.migrationJob.findUnique({ where: { id: job.id }, select: { logJson: true } }),
      db.jobCreatedItem.findMany({ where: { jobId: job.id }, select: { gid: true } }),
    ]);
    const saved = chunks.flatMap((c) => parseLogsJson(c.linesJson));
    await runJob(job.id, {
      shop, sourceShop, types: allowed, limits, mode, scheduleId, productFilter, options, instantSync: false,
      epoch: job.resumeCount,
      earlier: {
        logs: mergeLogTail(saved, parseLogsJson(row?.logJson)), chunked: saved.length, seq: last ? last.seq + 1 : 0,
        progress: [progress.all],
        progressSeq: progress.seq,
        created: (made || []).map((x) => x.gid),
        startedAt: job.createdAt,
      },
    });
  } catch (err) {
    console.error(`[jobs] ${job.id} not continued:`, err?.message || err);
    await db.migrationJob
      .updateMany({
        where: { id: job.id, status: "running", resumeCount: job.resumeCount },
        data: { status: "failed", error: String(err?.message || err).slice(0, 500), finishedAt: new Date(), resumeJson: null },
      })
      .then((r) => r.count && forgetProgress(job.id))
      .catch(() => {});
    await notifyIfScheduled(scheduleId, job.id);
  } finally {
    working.delete(job.id);
  }
}

// The sweep above runs only for a shop someone is looking at. The ticker calls
// this so a dead run (say an instant-sync whose queue rows were already taken)
// is marked failed, requeued and emailed about even when nobody opens the app.
export async function failAllStaleJobs() {
  const rows = await db.migrationJob.findMany({
    where: isStale(),
    distinct: ["shop"],
    select: { shop: true },
  });
  for (const { shop } of rows) {
    await failStaleJobs(shop).catch((err) =>
      console.error("[jobs] stale sweep failed for", shop, err?.message || err),
    );
  }
  return rows.length;
}

// ─── Keep a job's row fresh while it works ────────────────────────────────────
// For runners that write their row only now and then (undo, restore: every 10
// items, and one slow item can take minutes). Without it failStaleJobs could
// declare a working job dead and let a second run start beside it. Guarded on
// status "running" so a tick landing after the final write changes nothing.
// Returns the function that stops it.
export function startJobHeartbeat(jobId) {
  const timer = setInterval(() => {
    db.migrationJob
      .updateMany({ where: { id: jobId, status: "running" }, data: { status: "running" } })
      .catch(() => {});
  }, HEARTBEAT_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

// ─── One migration/sync at a time per shop ────────────────────────────────────
export async function getActiveJob(shop) {
  await failStaleJobs(shop);
  return db.migrationJob.findFirst({
    where: { shop, status: "running" },
    orderBy: { createdAt: "desc" },
  });
}

// ─── Start a job and return its id immediately ────────────────────────────────
// Returns the new job's id, or null when a run is already in flight for this
// shop. Callers must handle null — see the partial unique index created in
// migration 20260804150000_one_running_job_per_shop.
export async function startMigrationJob({
  shop,
  sourceShop,
  mode, // "migrate" | "sync"
  types,
  limits,
  scheduleId = null, // set only when a SyncSchedule started this run
  productFilter = null,
  options = {},
  instantSync = false, // started by instant sync: its product ids are requeued if it fails
}) {
  // Clear a dead "running" row first. Callers that skip getActiveJob (the
  // schedule runner) otherwise hit the one-running-job index on a row left by
  // a restarted machine and get "busy" on every try until someone opens the app.
  await failStaleJobs(shop);
  let job;
  try {
    job = await db.migrationJob.create({
      data: {
        shop,
        sourceShop,
        targetShop: shop,
        mode,
        dataTypes: types.join(","),
        status: "running",
        startedAt: new Date(),
        scheduleId,
        resumeJson: JSON.stringify({ productFilter, options }),
        // read back by failStaleJobs if this machine dies mid-run
        instantSyncIds:
          instantSync && productFilter?.ids?.length ? JSON.stringify(productFilter.ids.map(String)) : null,
      },
    });
  } catch (err) {
    // P2002 = unique constraint violation. The database refused a second
    // concurrent run for this shop, which is the outcome we want: the caller's
    // getActiveJob() check can pass for two requests at once, this cannot.
    if (err?.code === "P2002") return null;
    throw err;
  }

  // fire-and-forget: the runner keeps going after this request responds
  working.add(job.id);
  runJob(job.id, { shop, sourceShop, types, limits, mode, scheduleId, productFilter, options, instantSync }).catch((err) => {
    console.error(`Migration job ${job.id} crashed:`, err);
  }).finally(() => working.delete(job.id));

  return job.id;
}

// A run that only had items it could not copy is mailed about this rarely.
const PROBLEM_MAIL_EVERY_MS = 3 * 24 * 60 * 60 * 1000;

// ─── Tell the merchant, but only when there is something to tell ─────────────
// Manual runs are never mailed about: the merchant is watching the screen. A
// scheduled run is mailed only when it failed or actually created something,
// so a nightly sync over an unchanged catalogue stays silent.
export async function notifyIfScheduled(scheduleId, jobId) {
  if (!scheduleId) return;
  try {
    const [schedule, job] = await Promise.all([
      db.syncSchedule.findUnique({ where: { id: scheduleId } }),
      db.migrationJob.findUnique({ where: { id: jobId } }),
    ]);
    if (!schedule?.notify || !schedule.notifyEmail) return;
    if (!shouldNotifyForJob(job)) return;
    if (onlyProblems(job)) {
      const { count } = await db.syncSchedule.updateMany({
        where: {
          id: scheduleId,
          OR: [{ lastProblemMailAt: null }, { lastProblemMailAt: { lt: new Date(Date.now() - PROBLEM_MAIL_EVERY_MS) } }],
        },
        data: { lastProblemMailAt: new Date() },
      });
      if (!count) return;
    }
    await notifyScheduledRun({
      to: schedule.notifyEmail,
      shop: job.shop,
      sourceShop: job.sourceShop,
      job,
    });
  } catch (err) {
    // Never let mail failure change the outcome of a run.
    console.error("[schedules] notify failed:", err);
  }
}

// An instant-sync run that failed puts its product ids back on the queue
// (drainPair removed them when the run started). Bounded by
// lib/instant-sync-requeue.js so a pairing that always fails stops retrying.
async function requeueInstantSync(job) {
  if (!job.instantSync) return;
  try {
    const recentFailures = await db.migrationJob.count({
      where: {
        shop: job.shop,
        sourceShop: job.sourceShop,
        mode: "sync",
        scheduleId: null,
        // instant syncs only: a manual sync that failed says nothing about them
        instantSyncIds: { not: null },
        status: "failed",
        finishedAt: { gte: new Date(Date.now() - REQUEUE_WINDOW_MS) },
      },
    });
    const rows = instantSyncRequeueRows(job, recentFailures);
    if (!rows.length) {
      console.warn(`[instant-sync] job ${job.jobId} failed; product ids not requeued (${recentFailures} failed runs in the last hour)`);
      return;
    }
    await db.pendingProductSync.createMany({ data: rows, skipDuplicates: true });
  } catch (err) {
    console.error(`[instant-sync] requeue after failed job ${job.jobId} failed:`, err?.message || err);
  }
}

async function runJob(jobId, { shop, sourceShop, types, limits, mode, scheduleId, productFilter, options, instantSync, epoch = 0, earlier = null }) {
  const logs = earlier ? [...earlier.logs] : [];
  const begunAt = earlier?.startedAt || new Date();
  // this runner's row: not one that another server went on with since
  const mine = { id: jobId, resumeCount: epoch };
  let progressSeq = earlier?.progressSeq || 0;
  let dirty = false;
  const onLog = (msg) => {
    // Single chokepoint: job logs are persisted and shown on History, so every
    // line is scrubbed here rather than at each of the ~40 call sites. This
    // also covers PII echoed back inside Shopify userError / error messages.
    logs.push(`[${new Date().toISOString().slice(11, 19)}] ${redactPII(msg)}`);
    dirty = true;
  };

  // ── Quota billed as the run progresses, not at the end ──────────────────────
  // Charging only after runMigration() resolved meant an interrupted run was
  // free: a job killed after creating 2,900 products consumed no quota at all.
  // Items are counted here as they are created and flushed periodically, so
  // whatever a dead run produced has already been billed.
  const pendingQuota = {};
  let inFlightFlush = null;
  const onConsume = (type) => {
    pendingQuota[type] = (pendingQuota[type] || 0) + 1;
    flushQuota(); // at once: what a crash leaves unbilled is never billed
  };
  // Flushes are chained, never skipped: the final flush used to return early
  // when a timer flush was still in flight, so items created after that
  // snapshot were never billed.
  const flushQuota = () => {
    inFlightFlush = (inFlightFlush || Promise.resolve()).then(flushQuotaNow);
    return inFlightFlush;
  };
  const flushQuotaNow = async () => {
    const batch = {};
    let any = false;
    for (const [type, n] of Object.entries(pendingQuota)) {
      if (n > 0) {
        batch[type] = n;
        pendingQuota[type] = 0;
        any = true;
      }
    }
    if (!any) return;
    try {
      await consumeQuota(shop, batch);
    } catch {
      // Put it back rather than dropping it — the next flush retries.
      // Better to bill late than never.
      for (const [type, n] of Object.entries(batch)) {
        pendingQuota[type] = (pendingQuota[type] || 0) + n;
      }
    }
  };

  // Flush logs every 2s so polling clients see live progress, and touch the row
  // at least every HEARTBEAT_MS so failStaleJobs can tell "still working" from
  // "machine went away".
  //
  // Both writes are updateMany guarded on status:"running" rather than a plain
  // update. clearInterval() stops new ticks but cannot recall a write already
  // in flight, and such a write landing after the final "completed" update
  // would revive the job as running (or roll its log back). The guard makes a
  // late write match zero rows instead.
  // Created ids for Undo, written in batches like the quota above.
  // Each id carries the time it was recorded, strictly increasing, so Undo
  // removes them newest first even when a whole batch lands in one write.
  const createdGids = [];
  const stamp = createdStamp();
  const flushCreated = async () => {
    const batch = createdGids.splice(0);
    if (!batch.length) return;
    try {
      await db.jobCreatedItem.createMany({
        data: batch.map(({ gid, createdAt }) => ({ jobId, shop, gid, createdAt })),
      });
    } catch {
      createdGids.push(...batch);
    }
  };
  // At the end of a run there is no later flush to retry a failed write, so
  // it is tried up to 2 more times; ids still unsaved can't be undone, and
  // the log says so.
  const flushCreatedFinal = async () => {
    await flushCreated();
    for (let attempt = 0; attempt < 2 && createdGids.length; attempt++) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      await flushCreated();
    }
    if (createdGids.length) {
      const n = createdGids.length;
      onLog(`⚠ ${n} item${n === 1 ? "" : "s"} created by this run couldn't be recorded for Undo (database write failed), so Undo can't remove ${n === 1 ? "it" : "them"} — delete ${n === 1 ? "it" : "them"} in Shopify admin if needed.`);
      console.error(`[jobs] ${jobId}: ${n} created ids not saved for Undo`);
    }
  };

  // Full-log chunks (see readFullJobLog). Writes are chained so chunk rows
  // land in order and a failed write is retried by the next one.
  let chunkedUpTo = earlier?.chunked || 0;
  let chunkSeq = earlier?.seq || 0;
  let chunkWrite = Promise.resolve();
  const flushChunks = (final = false) => {
    chunkWrite = chunkWrite.then(async () => {
      const { rows, next, nextSeq } = logChunksToWrite(logs, chunkedUpTo, chunkSeq, { final });
      if (!rows.length) return;
      try {
        await db.jobLogChunk.createMany({
          data: rows.map((r) => ({ jobId, shop, seq: r.seq, linesJson: JSON.stringify(r.lines) })),
          skipDuplicates: true,
        });
        chunkedUpTo = next;
        chunkSeq = nextSeq;
      } catch {
        /* retried with the next flush */
      }
    });
    return chunkWrite;
  };

  let lastWriteAt = Date.now();
  let stopRequested = false;
  const flusher = setInterval(() => {
    flushQuota();
    flushCreated();
    flushChunks();
    db.migrationJob
      .findUnique({ where: { id: jobId }, select: { cancelRequested: true, status: true, resumeCount: true } })
      .then((j) => {
        // No longer "running": after minutes without the database this run was
        // given up as dead, and the merchant may have started it again. Two
        // runs at once could make items twice, so this one ends.
        if (!j || j.cancelRequested || (j.status && j.status !== "running") || (j.resumeCount ?? epoch) !== epoch) stopRequested = true;
      })
      .catch(() => {});
    if (dirty) {
      dirty = false;
      lastWriteAt = Date.now();
      db.migrationJob
        .updateMany({
          where: { ...mine, status: "running" },
          data: { logJson: safeLogsJson(logs) },
        })
        .catch(() => {});
    } else if (Date.now() - lastWriteAt >= HEARTBEAT_MS) {
      lastWriteAt = Date.now();
      // No content change — this exists purely to bump updatedAt.
      db.migrationJob
        .updateMany({
          where: { ...mine, status: "running" },
          data: { status: "running" },
        })
        .catch(() => {});
    }
  }, 2000);
  if (earlier) {
    onLog("↻ The server was restarted, so this run was interrupted for a few minutes. It goes on by itself now, behind the last item it finished.");
  }

  try {
    // Offline tokens expire after about an hour; these clients refresh
    // themselves so a long run doesn't turn into 401s half-way.
    const source = await refreshingAdmin(() => unauthenticated.admin(sourceShop)).ready();
    const target = await refreshingAdmin(() => unauthenticated.admin(shop)).ready();

    // Pairing settings that apply to every run between these two stores,
    // re-checked against the plan at run time (a downgrade switches them off).
    const usage = await getUsage(shop);
    const conn = await db.storeConnection.findFirst({
      where: { ownerShop: shop, sourceShop },
      select: { priceRuleJson: true },
    });
    let priceRule = parsePriceRule(conn?.priceRuleJson);
    if (ruleIsActive(priceRule) && types.includes("products")) {
      if (planHas(usage.plan, "priceRules")) {
        onLog(`Price rule for this store pair: ${describePriceRule(priceRule)}.`);
      } else {
        onLog("⚠ Your price rule is off: price rules are on the Starter plan and up. Prices are copied as they are.");
        priceRule = null;
      }
    }
    const keepBackups = mode === "sync" && planHas(usage.plan, "backups");
    if (keepBackups) {
      await purgeOldBackups(shop).catch(() => {});
      onLog("Backup on: anything this sync changes on existing products, collections, pages, blog posts, menus, redirects, store policies and store metafields, the sales channels it switches and the products it adds to collections can be restored from History for 30 days. An item whose backup can't be saved is left as it is. Images a sync adds are removed with Undo. Other data is overwritten without a backup.");
    }

    const result = await runMigration({
      source,
      target,
      types,
      limits,
      mode,
      onLog,
      onConsume,
      onCreated: (gid) => createdGids.push({ gid, createdAt: stamp() }),
      saveCreated: flushCreated,
      productQuery: productSearchQuery(productFilter),
      shouldStop: () => stopRequested,
      priceRule,
      onBackup: keepBackups ? backupWriter(jobId, shop) : null,
      options,
      pairingKey: `${sourceShop}>${shop}`,
      startedAt: begunAt,
      isCreatedItem: (gid) => isCreatedForPairing(db, { shop, sourceShop, gid }),
      recentCreatedItems: async (type, withinMs) =>
        (
          await db.jobCreatedItem.findMany({
            where: { shop, gid: { startsWith: `gid://shopify/${type}/` }, createdAt: { gte: new Date(Date.now() - withinMs) } },
            select: { gid: true },
            orderBy: { createdAt: "desc" },
            take: 2500,
          })
        ).map((r) => r.gid.split("?")[0]),
      productLinks: productLinks(db, { shop, sourceShop }),
      mediaLinks: mediaLinks(db, { shop, sourceShop }),
      progress: {
        rows: earlier?.progress,
        created: earlier?.created,
        save: (row) => db.jobProgress.create({ data: { jobId, seq: progressSeq++, dataJson: JSON.stringify(row) } }),
      },
    });
    await flushQuota();
    await flushCreatedFinal();
    await flushChunks(true);
    // one more try for a final chunk write that failed (readFullJobLog falls
    // back to logJson for lines the chunks lack)
    if (chunkedUpTo < logs.length) await flushChunks(true);

    const summary =
      mode === "dryrun"
        ? `${result.created} would be created · ${result.skipped} already on this store`
        : mode === "sync"
        ? `${result.created} new · ${result.updated} updated · ${result.skipped} unchanged`
        : result.summary;
    const limitNote = result.limitReached ? " · monthly plan limit reached, the rest was not copied" : "";
    const resumeNote = earlier ? ` · interrupted ${epoch > 1 ? "twice" : "once"} by a server restart, then finished` : "";

    clearInterval(flusher);
    const ended = await db.migrationJob.updateMany({
      where: mine,
      data: {
        status: result.stopped ? "stopped" : result.failed > 0 ? "partial" : "completed",
        itemCount: result.total,
        createdCount: result.created,
        updatedCount: result.updated,
        skippedCount: result.skipped,
        failedCount: result.failed,
        summary: summary + limitNote + resumeNote,
        resumeJson: null,
        statsJson: JSON.stringify(result.statsByType || {}),
        logJson: safeLogsJson(logs),
        finishedAt: new Date(),
      },
    });
    if (!ended.count) return; // another server goes on with it
    await forgetProgress(jobId);
    await db.storeConnection.updateMany({
      where: { ownerShop: shop, sourceShop },
      data: { lastUsedAt: new Date() },
    });
    await notifyIfScheduled(scheduleId, jobId);
  } catch (err) {
    clearInterval(flusher);
    // Bill whatever the run managed to create before it died.
    await flushQuota();
    await flushCreatedFinal().catch(() => {});
    await flushChunks(true).catch(() => {});
    const ended = await db.migrationJob
      .updateMany({
        where: mine,
        data: {
          status: "failed",
          error: String(err?.message || err).slice(0, 500),
          logJson: safeLogsJson(logs),
          finishedAt: new Date(),
          resumeJson: null,
        },
      })
      .catch(() => null);
    if (ended && !ended.count) return; // another server goes on with it
    if (ended) await forgetProgress(jobId);
    await requeueInstantSync({ jobId, shop, sourceShop, mode, scheduleId, productFilter, instantSync });
    // A scheduled run that died is exactly the case the merchant cannot see
    // for themselves, so this path always notifies.
    await notifyIfScheduled(scheduleId, jobId);
  }
}