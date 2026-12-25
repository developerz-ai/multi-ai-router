import type { Registry } from "./registry"

/**
 * The gauges that describe the accounts, declared apart from `series.ts` for its length alone. All
 * of them are cleared and rebuilt on every scrape (`account-metrics.ts`), so a deleted or renamed
 * account stops reporting instead of reading stale.
 */
export function createAccountSeries(registry: Registry) {
  return {
    accounts: registry.gauge({
      name: "router_accounts",
      help: "Accounts by status. cooling_down and exhausted are distinct and are never summed.",
      labels: ["provider", "status"],
    }),

    quotaUtilization: registry.gauge({
      name: "router_quota_utilization",
      help: "Fraction of a quota window consumed. Absent while the source reports nothing.",
      labels: ["account_id", "provider", "window"],
    }),

    quotaReset: registry.gauge({
      name: "router_quota_reset_seconds",
      help: "Seconds until a window resets. Absent for exhausted accounts — there is no reset.",
      labels: ["account_id", "window", "source"],
    }),

    quotaLastChecked: registry.gauge({
      name: "router_quota_last_checked_timestamp_seconds",
      help: "When the utilization above was last refreshed. Read the two together.",
      labels: ["account_id"],
    }),

    /**
     * The breaker's own `phase()` (docs/idea/05-routing-and-failover.md), not the stored `status` —
     * `router_accounts{status="cooling_down"}` only implies whether a timer or a human recovers an
     * account, never whether it is still counting down or already eligible for a probe. One series
     * per account per phase, zeroed for the phases it is not in, so an alert on `phase="blocked"`
     * falling to zero is a fact about the account, not a vanished series.
     */
    breakerState: registry.gauge({
      name: "router_breaker_state",
      help: "1 for an account's current circuit-breaker phase (closed, open, half-open, blocked), 0 for the others.",
      labels: ["account_id", "phase"],
    }),

    /**
     * Why a cooldown is not a spent window. A key the provider refused cools down and is re-tested
     * on a clock (`routing/breaker.ts`), so in the two series above it reads exactly like a limit:
     * `cooling_down`, `open`. This is the half an alert needs — a human has to fix these. Read from
     * the same health-overlaid snapshot as `router_accounts`, so an account the operator disabled
     * reads 0 here as it does in routing. One series per account, zeroed, cleared per scrape.
     */
    credentialRejected: registry.gauge({
      name: "router_credential_rejected",
      help: "1 while an account is cooling down because the provider refused its credential (a human should check the key), 0 otherwise.",
      labels: ["account_id"],
    }),

    /**
     * Which account a human has to sign in to. `router_accounts{status="needs_reauth"}` counts them
     * per provider, and a count that goes from two to three names nobody. The label is the
     * operator's own name for the account, so an alert can print it; the id keeps two accounts of
     * one name apart. One series per account, zeroed, so the alert sees it fall when it is fixed.
     */
    needsReauth: registry.gauge({
      name: "router_account_needs_reauth",
      help: "1 while an account needs a sign-in (status needs_reauth), 0 otherwise. account_label is the operator's name for it.",
      labels: ["account_id", "provider", "account_label"],
    }),
  }
}
