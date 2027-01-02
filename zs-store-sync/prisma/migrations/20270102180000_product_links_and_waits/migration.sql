-- Additive only: the version running before this one ignores all of it.

-- Which product here is the copy of which source product, and whether the run
-- that makes the copy is done with it.
CREATE TABLE "ProductLink" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "sourceShop" TEXT NOT NULL,
    "sourceGid" TEXT NOT NULL,
    "targetGid" TEXT NOT NULL,
    "unfinished" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductLink_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductLink_shop_sourceShop_sourceGid_key" ON "ProductLink"("shop", "sourceShop", "sourceGid");
CREATE INDEX "ProductLink_shop_targetGid_idx" ON "ProductLink"("shop", "targetGid");
CREATE INDEX "ProductLink_sourceShop_idx" ON "ProductLink"("sourceShop");

-- A shop/redact that couldn't be decided yet, because Shopify gave no clear
-- answer whether the store has the app installed again.
CREATE TABLE "PendingRedact" (
    "shop" TEXT NOT NULL,
    "firstUnclearAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingRedact_pkey" PRIMARY KEY ("shop")
);

-- Live stock sync: the one-time "these changes are right" of the merchant,
-- since when the source store can't be reached, and when mails about it and
-- about shared SKUs went out.
ALTER TABLE "LiveInventorySync" ADD COLUMN "approvedAt" TIMESTAMP(3);
ALTER TABLE "LiveInventorySync" ADD COLUMN "sourceDownSince" TIMESTAMP(3);
ALTER TABLE "LiveInventorySync" ADD COLUMN "sourceDownMailAt" TIMESTAMP(3);
ALTER TABLE "LiveInventorySync" ADD COLUMN "sharedSkuMailAt" TIMESTAMP(3);

-- Same as every other table (20261111120000_rls_all_tables): no Data API access.
ALTER TABLE "ProductLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PendingRedact" ENABLE ROW LEVEL SECURITY;
