import type { ProviderGroup } from "./account-groups"
import type { AccountSort } from "./account-sort"
import { sortAccounts } from "./account-sort"
import type { AccountView } from "./api/types"
import { type LaneGroup, timelineLane } from "./capacity-timeline"

// The Accounts page at phone width, pure half: one list of lanes in the page's own order, with the
// accounts that have no windows (metered keys) held back behind a "Show" so the list is the
// fleet's capacity and not its billing setup.
//
// Two steps, so the caller can run them on different clocks: the order is a sort (re-run on data,
// sort or a coarse clock), the lanes are cheap and follow the per-second countdown.

export interface MobileAccounts {
  /** Every account that has windows to draw, or a state in words (cooling, out, disabled). */
  readonly lanes: LaneGroup
  /** Metered accounts with no quota windows: one collapsed row until asked for. */
  readonly metered: LaneGroup
}

const SORT_TITLE: Readonly<Record<AccountSort, string>> = {
  soonest: "Soonest back",
  provider: "By provider",
  name: "By name",
}

/**
 * The phone list's order, from the same provider groups the desktop grid draws. "By provider" keeps
 * each provider's accounts together, in the desktop's group order, each group in its own routing
 * order; a priority sort across the whole fleet would interleave providers (A, B, A).
 */
export function orderMobileAccounts(
  groups: readonly ProviderGroup[],
  sort: AccountSort,
  nowMs: number,
): readonly AccountView[] {
  const accounts = groups.flatMap((group) => group.accounts)
  return sort === "provider" ? accounts : sortAccounts(accounts, sort, nowMs)
}

/** The lanes for accounts already in order: one per account, metered ones held back. */
export function mobileLanes(
  ordered: readonly AccountView[],
  sort: AccountSort,
  nowMs: number,
): MobileAccounts {
  const lanes = ordered.map((account) => timelineLane(account, nowMs))
  const windowed = lanes.filter((lane) => lane.kind !== "metered")
  const metered = lanes.filter((lane) => lane.kind === "metered")
  return {
    lanes: {
      provider: "phone-lanes",
      name: SORT_TITLE[sort],
      lanes: windowed,
      routable: windowed.filter((lane) => lane.routable).length,
    },
    metered: {
      provider: "phone-metered",
      name: "Metered, no windows",
      lanes: metered,
      routable: metered.filter((lane) => lane.routable).length,
    },
  }
}

/** Every group's queue in one: the phone list has one Reconnect pair, not one per provider. */
export function reconnectQueues(groups: readonly ProviderGroup[]): {
  readonly reconnectable: readonly AccountView[]
  readonly expiring: readonly AccountView[]
} {
  return {
    reconnectable: groups.flatMap((group) => group.reconnectable),
    expiring: groups.flatMap((group) => group.expiring),
  }
}

/** "3 metered accounts, no windows" — the collapsed row's words. */
export function meteredSummary(count: number): string {
  return `${count} metered account${count === 1 ? "" : "s"}, no windows`
}
