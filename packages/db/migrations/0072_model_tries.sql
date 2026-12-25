-- Models an account's provider has no listing for, and when each may next be asked about
-- (`packages/db/src/schema/model-tries.ts`). Empty until the first sweep. An older image neither
-- reads nor writes it, so both can run during a release. `IF NOT EXISTS` and the inline foreign key
-- by hand, so replaying this file over a schema that has the table is a no-op.
CREATE TABLE IF NOT EXISTS "model_tries" (
	"account_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"tried_at" timestamp with time zone,
	"next_try_at" timestamp with time zone,
	CONSTRAINT "model_tries_account_id_model_id_pk" PRIMARY KEY("account_id","model_id"),
	CONSTRAINT "model_tries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action
);
