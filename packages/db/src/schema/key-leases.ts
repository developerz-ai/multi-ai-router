import type { LeaseReportState } from "@multi-ai-router/core"
import { sql } from "drizzle-orm"
import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core"
import { accounts } from "./accounts"
import { apiKeys } from "./api-keys"
import { pools } from "./pools"

/**
 * One lease of a `generic-key` account's raw key to an app (key vending,
 * docs/plans/2026/12/06/101-key-vending/overview.md). Shared, not exclusive: many active leases may
 * name one account. **Never stores the credential** — the key is decrypted only into the issuing
 * response body.
 *
 * Active means `released_at IS NULL AND expires_at > now()`; `lease_sweep` stamps an expired row's
 * `released_at = expires_at` and deletes rows past `VEND_LEASE_RETENTION_DAYS`.
 */
export const keyLeases = pgTable(
  "key_leases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    poolId: uuid("pool_id")
      .notNull()
      .references(() => pools.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    routerKeyId: uuid("router_key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    issuedAt: timestamp("issued_at", { withTimezone: true, mode: "date" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true, mode: "date" }),
    /** What the app reported about the key, if anything. Text typed against core, like `outcome`. */
    reportedState: text("reported_state").$type<LeaseReportState>(),
    reportedAt: timestamp("reported_at", { withTimezone: true, mode: "date" }),
    /** The app's own words, ≤500 chars, redacted before write. */
    detail: text("detail"),
  },
  (table) => [
    // "How many live leases does this account hold" — the selection count.
    index("key_leases_active_account_idx")
      .on(table.accountId)
      .where(sql`${table.releasedAt} is null`),
    // The console's recent-leases list per pool.
    index("key_leases_pool_issued_idx").on(table.poolId, table.issuedAt.desc()),
  ],
)

export type KeyLeaseRow = typeof keyLeases.$inferSelect
