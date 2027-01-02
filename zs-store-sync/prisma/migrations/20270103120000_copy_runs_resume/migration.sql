-- Additive only: the version running before this one ignores both.

-- What a copy or sync was started with (product filter, options), so one cut
-- off by a server restart can go on by itself. JSON.
ALTER TABLE "MigrationJob" ADD COLUMN "resumeJson" TEXT;

-- How often that happened to this run; also tells two runners of one row apart.
ALTER TABLE "MigrationJob" ADD COLUMN "resumeCount" INTEGER NOT NULL DEFAULT 0;

-- How far a running copy or sync has come (lib/run-progress.js), so that it
-- goes on behind its last item. Rows are deleted when the run ends.
CREATE TABLE "JobProgress" (
    "jobId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "dataJson" TEXT NOT NULL,

    CONSTRAINT "JobProgress_pkey" PRIMARY KEY ("jobId","seq")
);

ALTER TABLE "JobProgress" ADD CONSTRAINT "JobProgress_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "MigrationJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- as on every table: only the app's own connection reads it
ALTER TABLE "JobProgress" ENABLE ROW LEVEL SECURITY;
