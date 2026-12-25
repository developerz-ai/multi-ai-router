import { integer, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core"
import { accounts } from "./accounts"

/**
 * Models the router asks an Account for once, because something named them and the Account's provider
 * has no listing to say whether it serves them (`services/models/discovery.ts`).
 *
 * One row per (account, model), and only the ladder lives here: whether the model is *listed* is a
 * `model_catalog` row's to say (`listing_source = 'answered'`). It is a table and not a
 * `model_catalog` label because a replica of the version before would read an unknown label as a
 * listed model, and a refused one must never be.
 *
 * Never swept: the rows are bounded by the accounts times the releases of their vendor, and the
 * cascade takes them with the account. A refused model does not stop being due: its waits grow to the
 * longest one, and it is asked for until an image ships it or a newer one of its line.
 */
export const modelTries = pgTable(
  "model_tries",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),

    /** Upstream-side id, in the spelling this Account's provider answers to. */
    modelId: text("model_id").notNull(),

    /** Requests spent asking. Written before each is sent, so a crash never repeats one. */
    tries: integer("tries").notNull().default(0),

    /** When the last of them was sent. NULL before the first. The daily bound counts these. */
    triedAt: timestamp("tried_at", { withTimezone: true, mode: "date" }),

    /** When it may be asked for. NULL once it answered: nothing is left to ask. */
    nextTryAt: timestamp("next_try_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.modelId] })],
)

export type ModelTryRow = typeof modelTries.$inferSelect
