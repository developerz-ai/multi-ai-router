import type { AccountSort } from "./account-sort"
import { sortAccounts } from "./account-sort"
import type { AccountView } from "./api/types"
import { type LaneGroup, timelineLane } from "./capacity-timeline"

// The Accounts page at phone width, pure half: one list of lanes in the page's own order, with the
// accounts that have no windows (metered keys) held back behind a "Show" so the list is the
// fleet's capacity and not its billing setup.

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

export function mobileAccounts(
  accounts: readonly AccountView[],
  sort: AccountSort,
  nowMs: number,
): MobileAccounts {
  const lanes = sortAccounts(accounts, sort, nowMs).map((account) => timelineLane(account, nowMs))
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

/** "3 metered accounts, no windows" — the collapsed row's words. */
export function meteredSummary(count: number): string {
  return `${count} metered account${count === 1 ? "" : "s"}, no windows`
}
