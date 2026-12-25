-- Whether a key was handed to a client by the console login (`/v1/connect`), which puts it under the
-- OpenRouter price ceiling wherever one is configured. False for every key that exists: none changes.
-- A constant default rewrites no row, and an older image never reads the column.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "via_connect" boolean DEFAULT false NOT NULL;
