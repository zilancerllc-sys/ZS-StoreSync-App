-- Additive only: the version running before this one ignores both.

-- What a copy or sync was started with (product filter, options), so one cut
-- off by a server restart can go on by itself. JSON.
ALTER TABLE "MigrationJob" ADD COLUMN "resumeJson" TEXT;

-- How often that happened to this run; also tells two runners of one row apart.
ALTER TABLE "MigrationJob" ADD COLUMN "resumeCount" INTEGER NOT NULL DEFAULT 0;
