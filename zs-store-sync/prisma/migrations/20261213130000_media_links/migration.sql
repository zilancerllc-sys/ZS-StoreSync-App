-- Which source media a sync added as which product media on the target store
-- (per store pairing), so a renamed copy isn't added again. Additive only.
CREATE TABLE "MediaLink" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "sourceShop" TEXT NOT NULL,
    "sourceMediaId" TEXT NOT NULL,
    "targetMediaId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MediaLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MediaLink_shop_sourceShop_sourceMediaId_key" ON "MediaLink"("shop", "sourceShop", "sourceMediaId");

ALTER TABLE "MediaLink" ENABLE ROW LEVEL SECURITY;
