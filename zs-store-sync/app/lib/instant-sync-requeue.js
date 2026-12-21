// app/lib/instant-sync-requeue.js
// drainPair (instant-sync.server.js) takes the queued product ids off the
// queue as soon as their run starts. When that run fails (no token, Shopify
// down) the ids would be gone for good and the edits never copied, so they go
// back on the queue — but only a bounded number of times, or a pairing whose
// token is permanently broken would start a failing run every minute.

// Failed instant-sync runs for one pair within REQUEUE_WINDOW_MS after which
// the ids are no longer put back (the next product edit queues them again).
export const MAX_RECENT_FAILURES = 3;
export const REQUEUE_WINDOW_MS = 60 * 60 * 1000;

// job: { instantSync, mode, scheduleId, shop, sourceShop, productFilter }
// recentFailures: failed instant-sync runs for this pair in the window,
// counting this one. → rows for pendingProductSync.createMany ([] = none).
export function instantSyncRequeueRows(job, recentFailures = 0) {
  if (!job?.instantSync || job.mode !== "sync" || job.scheduleId) return [];
  if (!job.shop || !job.sourceShop) return [];
  if (recentFailures > MAX_RECENT_FAILURES) return [];
  const ids = [...new Set((job.productFilter?.ids || []).map(String).filter((id) => /^\d+$/.test(id)))];
  return ids.map((productId) => ({ ownerShop: job.shop, sourceShop: job.sourceShop, productId }));
}
