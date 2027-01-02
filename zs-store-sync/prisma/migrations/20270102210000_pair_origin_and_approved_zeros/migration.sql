-- Additive only: the version running before this one ignores all of it.

-- true: a run of ours made this copy; false: it was only found to match.
ALTER TABLE "ProductLink" ADD COLUMN "created" BOOLEAN NOT NULL DEFAULT false;

-- Live stock sync: how many of the variants the merchant confirmed may still
-- drop to 0 under the one-time approval (approvedAt).
ALTER TABLE "LiveInventorySync" ADD COLUMN "approvedZeros" INTEGER;

-- What the merchant is shown before confirming: how many of the waiting
-- changes would set a variant to 0, and when that was counted.
ALTER TABLE "LiveInventorySync" ADD COLUMN "queuedZeros" INTEGER;
ALTER TABLE "LiveInventorySync" ADD COLUMN "zerosCountedAt" TIMESTAMP(3);
