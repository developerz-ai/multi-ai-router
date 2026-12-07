-- Explicit per-pool classification, so monitoring can tell a vend-only pool (structurally zero
-- inference serving members) from an inference pool with no healthy members. The schema snapshot
-- gained `kind` without DDL; this forward migration supplies it for databases at 0064 and earlier.
-- IF NOT EXISTS keeps replay over a partially migrated database a no-op.
ALTER TABLE "pools" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'inference' NOT NULL;--> statement-breakpoint
-- Existing all-vend pools predate the field. A pool is vend when it has at least one member and
-- none of its members is an inference provider (`generic-key` is the only vend provider).
-- Compare as text: upgrades can add the provider enum value in this same transaction.
UPDATE "pools" SET "kind" = 'vend'
WHERE EXISTS (SELECT 1 FROM "pool_members" WHERE "pool_members"."pool_id" = "pools"."id")
  AND NOT EXISTS (
    SELECT 1 FROM "pool_members"
    INNER JOIN "accounts" ON "accounts"."id" = "pool_members"."account_id"
    WHERE "pool_members"."pool_id" = "pools"."id" AND "accounts"."provider"::text <> 'generic-key'
  );
