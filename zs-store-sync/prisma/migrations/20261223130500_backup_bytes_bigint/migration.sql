-- A store's first backup can copy more than 2 GB of images: INTEGER overflowed
-- and failed the run after everything was stored.
ALTER TABLE "BackupRun" ALTER COLUMN "bytesStored" SET DATA TYPE BIGINT;
