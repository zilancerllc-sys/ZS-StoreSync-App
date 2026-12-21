-- A running backup touches heartbeatAt every minute, so a run left "running"
-- by a machine that stopped is closed after ~30 minutes instead of 12 hours.
ALTER TABLE "BackupRun" ADD COLUMN "heartbeatAt" TIMESTAMP(3);
