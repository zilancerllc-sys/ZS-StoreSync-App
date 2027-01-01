import test from "node:test";
import assert from "node:assert/strict";
import { canRestoreBackups, interruptedRetryAt, INTERRUPTED_RETRY_MS } from "../app/lib/backup-access.js";

const now = new Date("2026-12-22T12:00:00Z");

test("paid plans can always restore", () => {
  for (const p of ["starter", "growth", "pro"]) assert.equal(canRestoreBackups(p, null, now), true);
});

test("Free restores only while backups are inside the purge grace window", () => {
  assert.equal(canRestoreBackups("free", null, now), false);
  assert.equal(canRestoreBackups("free", new Date("2026-12-25T00:00:00Z"), now), true);
  assert.equal(canRestoreBackups("free", "2026-12-25T00:00:00Z", now), true);
  assert.equal(canRestoreBackups("free", new Date("2026-12-22T12:00:00Z"), now), false);
  assert.equal(canRestoreBackups("free", new Date("2026-12-20T00:00:00Z"), now), false);
  assert.equal(canRestoreBackups(undefined, "not a date", now), false);
});

test("an interrupted backup is retried within minutes", () => {
  assert.equal(interruptedRetryAt(now).getTime() - now.getTime(), INTERRUPTED_RETRY_MS);
  assert.ok(INTERRUPTED_RETRY_MS <= 10 * 60 * 1000);
});
