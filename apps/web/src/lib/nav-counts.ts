import type { AccountStatus } from "@multi-ai-router/core"

// The sidebar's counts, pure half. Overview carries the one that asks for a
// human (red); Accounts, Pools and Keys carry quiet totals. A count that is
// unknown (its list has not loaded) is absent, never 0: a "0" that is really
// "not yet" tells the operator nothing is wrong when that is not known.

/** The statuses only a person can clear: a reconnect or a top-up. */
const NEEDS_A_HUMAN: ReadonlySet<AccountStatus> = new Set(["needs_reauth", "exhausted"])

export interface NavCounts {
  readonly attention: number | undefined
  readonly accounts: number | undefined
  readonly pools: number | undefined
  readonly keys: number | undefined
}

export interface NavCountInputs {
  readonly accounts: readonly { readonly status: AccountStatus }[] | undefined
  readonly pools: readonly unknown[] | undefined
  readonly keys: readonly unknown[] | undefined
}

export function navCounts(input: NavCountInputs): NavCounts {
  return {
    attention: input.accounts?.filter((account) => NEEDS_A_HUMAN.has(account.status)).length,
    accounts: input.accounts?.length,
    pools: input.pools?.length,
    keys: input.keys?.length,
  }
}

/** Which count a nav entry shows, keyed by its path. */
export function countFor(
  path: string,
  counts: NavCounts,
): { readonly value: number; readonly urgent: boolean } | undefined {
  const pick = (value: number | undefined, urgent: boolean) =>
    value === undefined ? undefined : { value, urgent }
  switch (path) {
    case "/":
      // Nothing to show when nothing needs a person: a red 0 would still read as an alarm.
      return counts.attention === undefined || counts.attention === 0
        ? undefined
        : pick(counts.attention, true)
    case "/accounts":
      return pick(counts.accounts, false)
    case "/pools":
      return pick(counts.pools, false)
    case "/keys":
      return pick(counts.keys, false)
    default:
      return undefined
  }
}

/** What a screen reader hears after the entry's label. */
export function countLabel(count: { readonly value: number; readonly urgent: boolean }): string {
  return count.urgent ? `, ${count.value} need attention` : `, ${count.value}`
}
