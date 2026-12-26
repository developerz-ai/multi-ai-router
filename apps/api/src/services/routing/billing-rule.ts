import type { AccountSnapshot } from "./types"

/** What a billing rule reads of an account: whose it is and how it is paid. */
export type BilledAccount = Pick<AccountSnapshot, "provider" | "billing" | "routingVariants">

/**
 * Why this account may not be billed for this **upstream** model (after the alias map), as the
 * sentence the client reads; `null`, it may. The installation's own rule, built in
 * `dataplane/billing-rule.ts` and injected: this layer only asks.
 */
export type BillingRule = (account: BilledAccount, upstreamModel: string) => string | null
