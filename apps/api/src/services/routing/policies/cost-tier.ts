/**
 * `cost-tier` — spend what is already paid for first. Subscriptions, then pay-per-token, then free
 * (`BILLING_SPEND_ORDER`), by each account's `billing`.
 *
 * A subscription's flat fee is sunk: a token it serves costs nothing more, so it takes everything
 * until it filters out — a spent window, a cooldown — and only then does metered spend begin. Free
 * accounts come last, and only in a pool with a free tail; without one they never reach this
 * ordering for a named model (`free-tail.ts`).
 *
 * Within a tier the order is `sticky`'s: a session stays on its account (warm cache, and on the
 * Agent-SDK path a resumable conversation), and a fleet of new sessions spreads across the tier
 * rather than queueing on its first account the way `priority-failover` would.
 */

import { BILLING_SPEND_ORDER, DEFAULT_ACCOUNT_BILLING } from "@multi-ai-router/core"
import type { Candidate } from "../types"
import type { Policy } from "./order"
import { sticky } from "./sticky"

export const costTier: Policy = (input) => {
  // `sort` is stable, so each tier keeps sticky's order.
  const ordered = [...sticky(input).ordered].sort((left, right) => tier(left) - tier(right))
  return { ordered, notes: [] }
}

function tier(candidate: Candidate): number {
  return BILLING_SPEND_ORDER.indexOf(candidate.account.billing ?? DEFAULT_ACCOUNT_BILLING)
}
