-- One-time migration quotes (lib/migration-quote.js): a store asks the team
-- for a full migration, the owner sets a price, the store pays it through a
-- Shopify one-time charge. Additive only: one new table, nothing else changes.
-- Generated with `prisma migrate diff`; the partial index and RLS are by hand.
CREATE TABLE "MigrationQuote" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "note" TEXT NOT NULL DEFAULT '',
    "dataTypes" TEXT NOT NULL DEFAULT '',
    "sourceStore" TEXT,
    "amountCents" INTEGER,
    "ownerMessage" TEXT,
    "purchaseId" TEXT,
    "testCharge" BOOLEAN NOT NULL DEFAULT false,
    "quotedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MigrationQuote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MigrationQuote_shop_createdAt_idx" ON "MigrationQuote"("shop", "createdAt");

CREATE INDEX "MigrationQuote_status_createdAt_idx" ON "MigrationQuote"("status", "createdAt");

-- One open quote (requested or quoted) per store, enforced by the database so
-- two quick submits can't both pass the app's check. Prisma's schema language
-- cannot express a partial index; schema.prisma carries a note about it.
CREATE UNIQUE INDEX "MigrationQuote_one_open_per_shop"
  ON "MigrationQuote" ("shop")
  WHERE status IN ('requested', 'quoted');

-- Same as every other table (20261111120000_rls_all_tables): no Data API access.
ALTER TABLE "MigrationQuote" ENABLE ROW LEVEL SECURITY;
