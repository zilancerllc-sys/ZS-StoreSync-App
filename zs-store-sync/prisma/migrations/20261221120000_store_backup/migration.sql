-- Store Backup & Restore (store-backup.server.js): the store's own products,
-- backed up on a schedule. Additive only: seven new tables. Generated with
-- `prisma migrate diff`; the partial index and RLS are by hand.
-- CreateTable
CREATE TABLE "StoreBackup" (
    "shop" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRunAt" TIMESTAMP(3),
    "lastOkAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastSummary" TEXT,
    "lastError" TEXT,
    "productCount" INTEGER NOT NULL DEFAULT 0,
    "overCap" INTEGER NOT NULL DEFAULT 0,
    "alertEmail" TEXT,
    "lastAlertAt" TIMESTAMP(3),
    "purgeAfter" TIMESTAMP(3),
    "purgeWarnedAt" TIMESTAMP(3),
    "manualRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreBackup_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "BackupProduct" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productGid" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "skus" TEXT,
    "status" TEXT,
    "latestHash" TEXT NOT NULL,
    "versionCount" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "lastChangedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedVia" TEXT,
    "restoredAt" TIMESTAMP(3),
    "restoredAs" TEXT,
    "imageCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "BackupProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductVersion" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productGid" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "r2Key" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupImage" (
    "shop" TEXT NOT NULL,
    "srcKey" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "r2Key" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BackupImage_pkey" PRIMARY KEY ("shop","srcKey")
);

-- CreateTable
CREATE TABLE "BackupRun" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'schedule',
    "status" TEXT NOT NULL DEFAULT 'running',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "productsSeen" INTEGER NOT NULL DEFAULT 0,
    "newVersions" INTEGER NOT NULL DEFAULT 0,
    "imagesStored" INTEGER NOT NULL DEFAULT 0,
    "bytesStored" INTEGER NOT NULL DEFAULT 0,
    "deletedFound" INTEGER NOT NULL DEFAULT 0,
    "stockKey" TEXT,
    "summary" TEXT,
    "error" TEXT,

    CONSTRAINT "BackupRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductDeletion" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productGid" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductDeletion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupRestore" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "itemsJson" TEXT NOT NULL,
    "onHandleTaken" TEXT NOT NULL DEFAULT 'skip',
    "restoreStock" BOOLEAN NOT NULL DEFAULT true,
    "total" INTEGER NOT NULL DEFAULT 0,
    "done" INTEGER NOT NULL DEFAULT 0,
    "restored" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "logJson" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "BackupRestore_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StoreBackup_nextRunAt_idx" ON "StoreBackup"("nextRunAt");

-- CreateIndex
CREATE INDEX "StoreBackup_purgeAfter_idx" ON "StoreBackup"("purgeAfter");

-- CreateIndex
CREATE INDEX "BackupProduct_shop_deletedAt_idx" ON "BackupProduct"("shop", "deletedAt");

-- CreateIndex
CREATE INDEX "BackupProduct_shop_lastSeenAt_idx" ON "BackupProduct"("shop", "lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "BackupProduct_shop_productGid_key" ON "BackupProduct"("shop", "productGid");

-- CreateIndex
CREATE INDEX "ProductVersion_shop_productGid_capturedAt_idx" ON "ProductVersion"("shop", "productGid", "capturedAt");

-- CreateIndex
CREATE INDEX "BackupImage_shop_sha256_idx" ON "BackupImage"("shop", "sha256");

-- CreateIndex
CREATE INDEX "BackupRun_shop_startedAt_idx" ON "BackupRun"("shop", "startedAt");

-- CreateIndex
CREATE INDEX "ProductDeletion_shop_deletedAt_idx" ON "ProductDeletion"("shop", "deletedAt");

-- CreateIndex
CREATE INDEX "BackupRestore_shop_createdAt_idx" ON "BackupRestore"("shop", "createdAt");


-- One backup run at a time per store. Prisma can't express a partial index;
-- schema.prisma carries a note about it.
CREATE UNIQUE INDEX "BackupRun_one_running_per_shop"
  ON "BackupRun" ("shop")
  WHERE status = 'running';

-- Same as every other table (20261111120000_rls_all_tables): no Data API access.
ALTER TABLE "StoreBackup" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BackupProduct" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProductVersion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BackupImage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BackupRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProductDeletion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BackupRestore" ENABLE ROW LEVEL SECURITY;
