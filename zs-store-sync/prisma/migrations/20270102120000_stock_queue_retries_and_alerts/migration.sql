-- Additive only: the version running before this one ignores all of it.

-- A live stock change that couldn't be written is tried again later.
ALTER TABLE "PendingInventorySync" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PendingInventorySync" ADD COLUMN "notBefore" TIMESTAMP(3);

-- Queue rows being worked on, so a server that stops doesn't lose them.
CREATE TABLE "InFlightInventorySync" (
    "id" TEXT NOT NULL,
    "ownerShop" TEXT NOT NULL,
    "sourceShop" TEXT NOT NULL,
    "inventoryItemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InFlightInventorySync_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InFlightInventorySync_ownerShop_sourceShop_inventoryItemId_key" ON "InFlightInventorySync"("ownerShop", "sourceShop", "inventoryItemId");
CREATE INDEX "InFlightInventorySync_claimedAt_idx" ON "InFlightInventorySync"("claimedAt");

-- When the merchant was last mailed about a problem, so mails stay rare.
ALTER TABLE "SyncSchedule" ADD COLUMN "lastProblemMailAt" TIMESTAMP(3);
ALTER TABLE "StoreBackup" ADD COLUMN "lastFailAlertAt" TIMESTAMP(3);

-- Same as every other table (20261111120000_rls_all_tables): no Data API access.
ALTER TABLE "InFlightInventorySync" ENABLE ROW LEVEL SECURITY;
