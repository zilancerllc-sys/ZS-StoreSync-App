-- One running restore per store, and a heartbeat so a restarted machine never
-- runs a restore that another machine is still working on.
ALTER TABLE "BackupRestore" ADD COLUMN "heartbeatAt" TIMESTAMP(3);

-- close any duplicates before the unique index (keeps the oldest)
UPDATE "BackupRestore" r SET "status" = 'stopped', "finishedAt" = NOW()
WHERE r."status" = 'running'
  AND EXISTS (SELECT 1 FROM "BackupRestore" o WHERE o."shop" = r."shop" AND o."status" = 'running' AND o."createdAt" < r."createdAt");

CREATE UNIQUE INDEX "BackupRestore_one_running_per_shop" ON "BackupRestore"("shop") WHERE "status" = 'running';
