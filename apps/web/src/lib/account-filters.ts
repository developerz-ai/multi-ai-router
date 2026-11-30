import type { AccountStatus } from "@multi-ai-router/core"
import { STATUS_DISPLAY_ORDER, statusLabel } from "./account-status"
import type { AccountView } from "./api/types"
import { providerDisplayName } from "./provider-display"

// The accounts page's two filter rows, as chips with counts. Pure: the account list and the
// current selection in, chips out.
//
// Each row counts *with the other row applied*: picking a provider narrows the status counts to
// that provider, so "Exhausted 2" always means two cards will be left after the press.

export interface AccountFilter {
  readonly status: AccountStatus | ""
  readonly provider: string
}

export interface FilterChip {
  /** `""` is "all". */
  readonly value: string
  readonly label: string
  readonly count: number
}

export function matchesFilter(account: AccountView, filter: AccountFilter): boolean {
  return (
    (filter.status === "" || account.status === filter.status) &&
    (filter.provider === "" || account.provider === filter.provider)
  )
}

/** Every status, always, in lifecycle order: "Exhausted 0" is an answer, not noise. */
export function statusChips(
  accounts: readonly AccountView[],
  filter: AccountFilter,
): readonly FilterChip[] {
  const scoped = accounts.filter((account) => matchesFilter(account, { ...filter, status: "" }))
  return [
    { value: "", label: "All", count: scoped.length },
    ...STATUS_DISPLAY_ORDER.map((status) => ({
      value: status,
      label: statusLabel(status),
      count: scoped.filter((account) => account.status === status).length,
    })),
  ]
}

/**
 * Only providers the fleet has accounts on, plus the selected one so a chip never vanishes from
 * under the operator's press. A chip for every provider the router could drive would be a menu,
 * not a filter.
 */
export function providerChips(
  accounts: readonly AccountView[],
  filter: AccountFilter,
): readonly FilterChip[] {
  const scoped = accounts.filter((account) => matchesFilter(account, { ...filter, provider: "" }))
  const ids = new Set<string>(accounts.map((account) => account.provider))
  if (filter.provider !== "") ids.add(filter.provider)
  return [
    { value: "", label: "All", count: scoped.length },
    ...[...ids]
      .map((id) => ({
        value: id,
        label: providerDisplayName(id),
        count: scoped.filter((account) => account.provider === id).length,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ]
}
