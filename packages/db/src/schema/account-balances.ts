import { sql } from "drizzle-orm"
import {
  check,
  doublePrecision,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core"
import { accounts } from "./accounts"

/**
 * The prepaid balance a provider last stated for one account, one row per currency it holds,
 * written only by `balance_read` (docs/idea/03-providers.md#prepaid-balance-read-off-the-request-path). A display fact: nothing
 * on the data plane reads it, and a failed read leaves the last snapshot to age rather than erasing
 * it — `fetched_at` is what tells the console it is stale.
 *
 * `available` may be negative: a provider that lets a balance run into debt says so. It is in
 * `currency` units, stored as the provider's own number, never converted.
 */
export const accountBalances = pgTable(
  "account_balances",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    currency: text("currency").notNull(),
    available: doublePrecision("available").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.currency] }),
    check("account_balances_currency_nonempty", sql`length(${table.currency}) > 0`),
  ],
)

export type AccountBalanceRow = typeof accountBalances.$inferSelect
