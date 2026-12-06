import type { AccountBilling } from "@multi-ai-router/core"

/**
 * How an Account's billing mode is worded wherever the console shows it.
 *
 * One place, because the same two words appear on the add form, the edit dialog and the accounts
 * table, and the distinction they carry is the whole point: a `subscription` account's cost figure
 * is an attribution rather than a bill, and a table that called it "spend" in one column and
 * "notional" in another would be describing two things.
 */

/** What the operator picks between. `metered` is the default an unstated account holds. */
export const BILLING_OPTIONS: readonly { value: AccountBilling; label: string }[] = [
  { value: "metered", label: "Metered — billed per token" },
  { value: "subscription", label: "Subscription — flat fee for the period" },
  { value: "free", label: "Free — costs nothing per token" },
]

/** One word for a dense table cell. */
export function billingLabel(billing: AccountBilling): string {
  return billing
}

/**
 * What pricing an account this way does to its usage figures — the consequence, not the setting.
 * Shown beside the control, because "metered vs subscription" only means something to an operator
 * who knows which column it moves.
 */
export function billingConsequence(billing: AccountBilling): string {
  switch (billing) {
    case "subscription":
      return "A flat fee has no per-request charge, so this account's usage is valued at the vendor's public API rate and reported as notional — an attribution, shown apart from metered spend and never summed with it."
    case "free":
      return "Every request books a measured $0 as real spend. In a cost-tier pool it is tried last, and serves a named model only when the pool's free tail is on."
    case "metered":
      return "Priced per token at the vendor's published rate and reported as real spend."
  }
}
