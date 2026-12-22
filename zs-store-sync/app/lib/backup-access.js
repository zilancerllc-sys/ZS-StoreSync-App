// Who may restore from backups, and when an interrupted backup is retried.
// Pure: no network, no database.
import { backupPlan } from "./store-backup-core.js";

// A paid plan restores. A store that dropped to Free keeps restoring while its
// backups are still held, i.e. until the purge date (purgeAfter) passes.
export function canRestoreBackups(plan, purgeAfter, now = new Date()) {
  if (backupPlan(plan)) return true;
  if (!purgeAfter) return false;
  const t = new Date(purgeAfter).getTime();
  return Number.isFinite(t) && t > now.getTime();
}

// A backup run cut off by a restart is tried again this soon, instead of
// waiting for the next scheduled slot (up to 24 hours away).
export const INTERRUPTED_RETRY_MS = 5 * 60 * 1000;
export function interruptedRetryAt(now = new Date()) {
  return new Date(now.getTime() + INTERRUPTED_RETRY_MS);
}
