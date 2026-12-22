import { BILLING_SPEND_ORDER, DEFAULT_ACCOUNT_BILLING } from "@multi-ai-router/core/browser"
import { isRoutableNow } from "./account-status"
import type { AccountView, PoolMemberView, PoolView, QuotaWindowView } from "./api/types"
import { parseInstant } from "./quota-windows"

// A pool's members as a policy overview: the order a ranked policy tries them in. Pure: pool,
// accounts (by id) and a clock in.
//
// The mirror of `apps/api/src/services/routing/policies/*`, as far as a static view can be one.
// `priority-failover`, `weighted`, `quota-aware` and `cost-tier` (by billing tier) have a stable rank the console can draw; the
// rotating policies (`sticky`, `round-robin`, `least-used`) pick their head per session or per
// in-flight count, so they have no fixed order: they keep the declared order and claim no rank.
//
// Only an eligible member is ranked. Filtering runs before the policy, so an exhausted weight-300
// member is never tried, and calling the member behind it "2nd" would be false. Unavailable
// members follow the ranked ones, unranked; a `p<n>` stays on them because it is a setting.
//
// The overflow member is withheld from the policy server-side, so it is withheld here too: it is
// returned apart, for the parked tray, and never appears in `ordered`.

export interface OrderedMember {
  readonly member: PoolMemberView
  /** `p1`, `2nd · w 300`, `1st` — or null where the policy has no fixed rank. */
  readonly marker: string | null
}

export interface PoolLayout {
  readonly ordered: readonly OrderedMember[]
  readonly parked: PoolMemberView | null
}

interface Ranked {
  readonly member: PoolMemberView
  readonly declared: number
}

export function poolLayout(
  pool: Pick<PoolView, "policy" | "members" | "overflowAccountId" | "freeTail">,
  accounts: ReadonlyMap<string, AccountView>,
  nowMs: number,
): PoolLayout {
  const parked = pool.members.find((member) => member.accountId === pool.overflowAccountId) ?? null
  const primary: Ranked[] = pool.members
    .map((member, declared) => ({ member, declared }))
    .filter((entry) => entry.member !== parked)
  const windowsOf = (member: PoolMemberView) =>
    accounts.get(member.accountId)?.availability?.quotaWindows
  const eligible = primary.filter(({ member }) => isRoutableNow(member.status, windowsOf(member)))
  const unavailable = primary.filter((entry) => !eligible.includes(entry))

  switch (pool.policy) {
    case "priority-failover":
      return {
        parked,
        ordered: primary
          .sort((a, b) => a.member.priority - b.member.priority || a.declared - b.declared)
          .map(({ member }) => ({ member, marker: `p${member.priority}` })),
      }
    case "weighted": {
      const heaviest = (a: Ranked, b: Ranked) =>
        b.member.weight - a.member.weight || a.declared - b.declared
      return {
        parked,
        ordered: [
          ...eligible.sort(heaviest).map(({ member }, index) => ({
            member,
            marker: `${ordinal(index + 1)} · w ${member.weight}`,
          })),
          ...unavailable.sort(heaviest).map(({ member }) => ({
            member,
            marker: `w ${member.weight}`,
          })),
        ],
      }
    }
    case "quota-aware":
      return {
        parked,
        ordered: [
          ...byHeadroom(eligible, windowsOf, nowMs),
          ...unavailable.map(({ member }) => ({ member, marker: null })),
        ],
      }
    case "cost-tier":
      return {
        parked,
        ordered: [
          ...byTier(eligible, accounts, pool.freeTail === true),
          ...unavailable.map(({ member }) => ({ member, marker: null })),
        ],
      }
    case "sticky":
    case "round-robin":
    case "least-used":
      return { parked, ordered: primary.map(({ member }) => ({ member, marker: null })) }
  }
}

/**
 * Subscription, metered, free — the tier is the rank; within one, sessions spread (`sticky`), so a
 * member carries its tier rather than a position. A free member with no free tail serves only the
 * `free` model, and says so.
 */
function byTier(
  eligible: readonly Ranked[],
  accounts: ReadonlyMap<string, AccountView>,
  freeTail: boolean,
): readonly OrderedMember[] {
  const billingOf = (member: PoolMemberView) =>
    accounts.get(member.accountId)?.billing ?? DEFAULT_ACCOUNT_BILLING
  const tier = (entry: Ranked) => BILLING_SPEND_ORDER.indexOf(billingOf(entry.member))
  return [...eligible]
    .sort((a, b) => tier(a) - tier(b) || a.declared - b.declared)
    .map(({ member }) => {
      const billing = billingOf(member)
      return {
        member,
        marker: billing === "free" && !freeTail ? 'free · "free" only' : billing,
      }
    })
}

/** Most headroom first; members with no continuous reading follow in declared order. */
function byHeadroom(
  eligible: readonly Ranked[],
  windowsOf: (member: PoolMemberView) => readonly QuotaWindowView[] | undefined,
  nowMs: number,
): readonly OrderedMember[] {
  const scored = eligible.map((entry) => ({
    ...entry,
    headroom: continuousHeadroom(windowsOf(entry.member) ?? [], nowMs),
  }))
  const ranked = scored
    .filter((entry) => entry.headroom !== null)
    .sort((a, b) => (b.headroom ?? 0) - (a.headroom ?? 0) || a.declared - b.declared)
  const unranked = scored.filter((entry) => entry.headroom === null)
  return [...ranked, ...unranked].map(({ member }, index) => ({
    member,
    marker: ordinal(index + 1),
  }))
}

/**
 * `1 - peak` over continuous, unexpired readings — the router's `continuousQuotaHeadroom`. A
 * threshold-triggered reading is an alarm, not a gauge, and the router does not rank on it.
 */
function continuousHeadroom(windows: readonly QuotaWindowView[], nowMs: number): number | null {
  let peak: number | null = null
  for (const window of windows) {
    if (window.utilizationSource !== "continuous" || window.utilization === null) continue
    const resetsAtMs = parseInstant(window.resetsAt)
    if (resetsAtMs !== null && resetsAtMs <= nowMs) continue
    peak = Math.max(peak ?? window.utilization, window.utilization)
  }
  return peak === null ? null : 1 - peak
}

export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  const suffix = teen ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")
  return `${n}${suffix}`
}
