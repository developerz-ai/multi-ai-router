import type { AccountStatus } from "@multi-ai-router/core"

// The sidebar's one count, pure half: on Overview, the accounts only a person
// can bring back. Unknown (the list has not loaded) and zero both render nothing:
// a "0" that is really "not yet" would say nothing is wrong when that is not
// known, and a red 0 still reads as an alarm.

/** The statuses only a person can clear: a reconnect or a top-up. */
const NEEDS_A_HUMAN: ReadonlySet<AccountStatus> = new Set(["needs_reauth", "exhausted"])

export function attentionCount(
  accounts: readonly { readonly status: AccountStatus }[] | undefined,
): number | undefined {
  return accounts?.filter((account) => NEEDS_A_HUMAN.has(account.status)).length
}

/** The count a nav entry shows, keyed by its path; only Overview has one. */
export function countFor(path: string, attention: number | undefined): number | undefined {
  return path === "/" && attention !== undefined && attention > 0 ? attention : undefined
}

/** What a screen reader hears after the entry's label. */
export function countLabel(count: number): string {
  return `, ${count} need attention`
}
