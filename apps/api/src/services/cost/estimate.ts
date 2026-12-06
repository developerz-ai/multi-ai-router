import {
  type AccountBilling,
  DEFAULT_ACCOUNT_BILLING,
  type ProviderId,
} from "@multi-ai-router/core"
import type { CostBasis } from "@multi-ai-router/db"
import type { TokenCounts } from "../usage"
import { lookupRates } from "./prices"
import type { RateCard, RateLookup } from "./rates"

/**
 * What one attempt cost, or an honest admission that nobody knows.
 *
 * Pure arithmetic over an injected price lookup: no clock, no store, no network, so it runs on the
 * request path beside the rest of the record assembly. The lookup defaults to the table shipped with
 * the image; a deployment with operator overrides passes the warm book instead, and this function
 * never learns the difference. Three outcomes, and the third is a feature:
 *
 * | Basis | When | Reported as |
 * |---|---|---|
 * | `metered` | A priced model on a pay-per-token account | Real spend |
 * | `notional` | A priced model on a **subscription** account — a flat fee has no per-request charge, so this is an attribution: "what this would have cost on the API" | A separate total, never summed with metered |
 * | `unknown` | No shipped rate for that provider + model, and no figure the upstream reported | NULL, never zero |
 * | `metered` `$0` | Any attempt on a **free** account — zero is what it cost, measured | Real spend of nothing |
 *
 * A rate, when one is known, prices the attempt. Absent one, a figure the upstream itself reported
 * (`CostInput.reportedCost`) is booked as it stands. A provider that reports its price ships no table
 * (`prices.ts`), so a rate there is the operator's own override, and the operator's word wins.
 *
 * docs/idea/08-observability.md#cost-estimation.
 */

export interface CostEstimate {
  /** Dollars, as a decimal string at the column's scale. Null when no rate is known. */
  readonly costEstimate: string | null
  readonly costBasis: CostBasis
  /** `reported`: the upstream's own figure for what it billed. Absent: priced from a rate. */
  readonly source?: "reported"
}

/** No rate, no number. `unknown` is a reported fact, not a default that stands in for one. */
export const UNKNOWN_COST: CostEstimate = { costEstimate: null, costBasis: "unknown" }

/** `cost_estimate` is `numeric(14, 6)`: six decimals, eight digits ahead of the point. */
const COST_SCALE = 6
const COST_CEILING = 100_000_000
const PER_MTOK = 1_000_000

/**
 * Which basis a priced attempt is reported under, from the **Account's** billing mode.
 *
 * An account property, not a provider one. A hardcoded set of "subscription providers" was right
 * about the two providers sold only that way and wrong about every other: z.ai, Kimi and MiniMax
 * each sell a flat-fee coding plan behind the same endpoint and key shape as their metered API, and
 * nothing on the wire tells them apart. The operator records which they bought
 * (`AccountBilling`), and the two providers that are always a subscription say so through their
 * driver rather than through a list kept here — see `providers/types.ts`.
 */
const BASIS: Readonly<Record<AccountBilling, CostBasis>> = {
  metered: "metered",
  subscription: "notional",
  // Only ever `$0` (`FREE_COST`): a measured zero is real spend, and summing it changes nothing.
  free: "metered",
}

/**
 * What an attempt on a `free` account cost: nothing, measured. Not `unknown` — the price is known to
 * be zero, and an unknown would read as "unpriced" to everything ranking or totalling spend (prod:
 * kilo, nvidia and ollama attempts booked NULL). Neither a shipped rate nor an upstream's figure
 * overrides the operator's word that this account costs nothing.
 */
const FREE_COST: CostEstimate = { costEstimate: (0).toFixed(COST_SCALE), costBasis: BASIS.free }

export interface CostInput {
  readonly accountId?: string
  readonly provider: ProviderId | null
  /**
   * The model that actually went **upstream** — after the account's alias map — because that is the
   * name the upstream billed.
   */
  readonly model: string
  readonly tokens: TokenCounts
  /** How the account is billed. Defaults to metered, the value an unstated account row holds. */
  readonly billing?: AccountBilling
  /**
   * The operator's price book, when one is wired. Absent prices off the table shipped in the image,
   * which is also what a router booted without a database-backed book must do.
   */
  readonly prices?: RateLookup
  /**
   * Dollars the upstream itself says it billed for this attempt
   * (`ResponseObservationDescriptor.reportedCost`). Read only when no rate is known.
   */
  readonly reportedCost?: number | null
}

/** Price one attempt. */
export function estimateCost(input: CostInput): CostEstimate {
  const { provider, tokens } = input
  if (provider === null) return UNKNOWN_COST
  if (input.billing === "free") return FREE_COST
  const rates = (input.prices ?? lookupRates)(provider, input.model, {
    accountId: input.accountId,
    billing: input.billing ?? DEFAULT_ACCOUNT_BILLING,
    cacheWriteTokens: tokens.cacheWriteTokens,
  })
  if (rates === null) return reported(input)

  // The prompt is every input direction, cached or not: what a long-context tier is measured
  // against is how much context the request carried, not how much of it missed the cache.
  const promptTokens = tokens.tokensIn + tokens.cacheReadTokens + tokens.cacheWriteTokens
  const tier = rates.longContext
  const card: RateCard = tier !== undefined && promptTokens >= tier.fromPromptTokens ? tier : rates

  const oneHour = Math.min(tokens.cacheWrite1hTokens ?? 0, tokens.cacheWriteTokens)
  const dollars =
    (tokens.tokensIn * card.inputPerMtok +
      tokens.tokensOut * card.outputPerMtok +
      tokens.cacheReadTokens * card.cacheReadPerMtok +
      (tokens.cacheWriteTokens - oneHour) * card.cacheWritePerMtok +
      oneHour * (card.cacheWrite1hPerMtok ?? card.cacheWritePerMtok)) /
    PER_MTOK

  return priced(dollars, input.billing)
}

/** The upstream's own figure, or unknown when it stated none. */
function reported(input: CostInput): CostEstimate {
  const dollars = input.reportedCost
  if (dollars === undefined || dollars === null) return UNKNOWN_COST
  const estimate = priced(dollars, input.billing)
  return estimate.costEstimate === null ? estimate : { ...estimate, source: "reported" }
}

function priced(dollars: number, billing: AccountBilling | undefined): CostEstimate {
  // A count an upstream reported wrong can price past what the column holds. Unknown is both the
  // honest answer and the writable one: a value the column rejects fails the insert and takes every
  // other record batched with it down too.
  if (!Number.isFinite(dollars) || dollars < 0 || dollars >= COST_CEILING) return UNKNOWN_COST

  const costEstimate = dollars.toFixed(COST_SCALE)
  // Rounding can cross the exact integer ceiling even when the unrounded double is below it.
  if (Number(costEstimate) >= COST_CEILING) return UNKNOWN_COST

  return { costEstimate, costBasis: BASIS[billing ?? DEFAULT_ACCOUNT_BILLING] }
}
