-- A product restored once and deleted again kept its old restoredAt, which hid
-- it from the deleted list. Deleting now clears restoredAt; fix existing rows.
UPDATE "BackupProduct" SET "restoredAt" = NULL, "restoredAs" = NULL
WHERE "deletedAt" IS NOT NULL AND "restoredAt" IS NOT NULL AND "restoredAt" < "deletedAt";
