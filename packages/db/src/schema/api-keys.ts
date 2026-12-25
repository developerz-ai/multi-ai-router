import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"
import { keyOwnerKind, keyScope } from "./enums"

/**
 * A router-issued `mar_live_…` credential.
 *
 * Deliberately encrypted, not hashed, and never "shown once": the operator can
 * decrypt and copy the value from the admin plane at any time without rotating
 * it. Verification is prefix lookup -> decrypt -> constant-time compare, which
 * is why `prefix` is indexed and stored in clear.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    /** Required, human-chosen: `sebastian-laptop`, `ci-agent-3`. */
    name: text("name").notNull(),

    /** AES-256-GCM ciphertext of the full key. Admin plane only, never the data plane. */
    value: text("value").notNull(),

    /** Short leading slice, in clear and indexed. Turns verification into one row fetch. */
    prefix: text("prefix").notNull(),

    scope: keyScope("scope").notNull().default("all"),

    /**
     * Attribution labels (issue #219): who a key was issued to, and what it is
     * for. They never gate a request — the data plane does not read them — and
     * every one is nullable, so a key minted before they existed is simply
     * unlabelled. `owner`/`tool` are lowercase slugs so a usage view can group
     * on them; the `<owner>/<tool>` key-name convention is documentation only.
     */
    owner: text("owner"),
    ownerKind: keyOwnerKind("owner_kind"),
    tool: text("tool"),
    purpose: text("purpose"),

    /**
     * Per-key ceiling. NULL means no per-key limit.
     *
     * Enforced in the data plane (`services/dataplane/limits.ts`): an exact sliding
     * window, charged before the request body is read. In-memory and therefore per
     * replica — two replicas admit up to twice the ceiling, the deliberate trade the
     * overhead budget makes (no shared counter on the request path).
     */
    rateLimitRequests: integer("rate_limit_requests"),
    rateLimitWindowSeconds: integer("rate_limit_window_seconds"),

    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),

    /**
     * Handed to a client by the console login (`/v1/connect`) instead of minted on the Keys page.
     * Such a key is under the OpenRouter price ceiling wherever one is configured: nobody chose its
     * id, so no `OPENROUTER_MAX_PRICE_KEYS` can name it before it is in use (0071).
     */
    viaConnect: boolean("via_connect").notNull().default(false),

    /** Excluded from verification immediately; the row is purged later by the janitor. */
    revoked: boolean("revoked").notNull().default(false),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),

    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // The verification hot path. Not unique: a prefix collision is possible and
    // is resolved by the constant-time compare, not by the index.
    index("api_keys_prefix_idx").on(table.prefix),
    index("api_keys_revoked_at_idx").on(table.revokedAt),
    // Names identify keys on the console and in usage reports. The admin service checks under an
    // advisory lock; this is what holds for every other writer (0045).
    uniqueIndex("api_keys_name_key").on(table.name),
  ],
)

export type ApiKeyRow = typeof apiKeys.$inferSelect
export type NewApiKeyRow = typeof apiKeys.$inferInsert
