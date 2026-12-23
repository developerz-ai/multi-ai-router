import type { AccountBilling, QuotaWindowKind } from "./account"

// Apart from the schemas in `account.ts` so that `browser.ts` can carry them without Zod.

/**
 * The order `cost-tier` spends the classes in, cheapest commitment first: what is already paid for,
 * then pay-per-token, then free. Also the order `GET /v1/models` picks a model's `billing_class` by.
 */
export const BILLING_SPEND_ORDER: readonly AccountBilling[] = ["subscription", "metered", "free"]

/** What an Account is unless its provider forces otherwise, and what a migration backfills. */
export const DEFAULT_ACCOUNT_BILLING: AccountBilling = "metered"

/**
 * How long each window spans, so "tokens used *in this window*" has a start instant.
 *
 * A window's start is `resetsAt - span`, which is the only way to bound the usage query correctly:
 * "the last five hours from now" is a different range from "the five hours this window covers", and
 * they diverge by exactly however long ago the window opened.
 *
 * `overage` has no span — it is a paid allowance beside the included windows, not a rolling clock —
 * so it is absent rather than guessed, and a bar is simply not drawn for it.
 */
export const QUOTA_WINDOW_SPAN_MS: Readonly<Partial<Record<QuotaWindowKind, number>>> = {
  five_hour: 5 * 60 * 60 * 1_000,
  seven_day: 7 * 24 * 60 * 60 * 1_000,
  seven_day_opus: 7 * 24 * 60 * 60 * 1_000,
  seven_day_sonnet: 7 * 24 * 60 * 60 * 1_000,
}
