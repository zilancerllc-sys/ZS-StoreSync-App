-- Full run log in chunks, so the CSV report is complete for big runs
-- (MigrationJob.logJson is trimmed to ~100 KB). Additive only.
CREATE TABLE "JobLogChunk" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "linesJson" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobLogChunk_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "JobLogChunk_jobId_seq_key" ON "JobLogChunk"("jobId", "seq");
CREATE INDEX "JobLogChunk_shop_idx" ON "JobLogChunk"("shop");

ALTER TABLE "JobLogChunk" ADD CONSTRAINT "JobLogChunk_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "MigrationJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "JobLogChunk" ENABLE ROW LEVEL SECURITY;
