-- Instant-sync product ids on the run, so a run cut off by a restart can requeue them.
ALTER TABLE "MigrationJob" ADD COLUMN "instantSyncIds" TEXT;
