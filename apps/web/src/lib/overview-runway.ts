import type { ProviderId } from "@multi-ai-router/core"
import { needsPerson } from "./account-sort"
import type { AccountView, QuotaWindowView } from "./api/types"
import { providerDisplayName } from "./provider-display"
import { measuredFraction } from "./quota-measured"
import { parseInstant } from "./quota-windows"
import { liveWindows } from "./window-liveness"

// Overview's fleet runway, pure half: how much subscription capacity is left per provider family
// and when the next window gives some back. Pure: the list and `nowMs` in, figures out.
//
// The runway is subscription capacity only: metered accounts are left out of the share and the
// next reset, even one carrying a window of its own (its resets still reach the timeline and the
// next-events list), and are counted so their absence is named. A routable account's capacity left is one minus its *binding* window (the most
// used one); cooling, exhausted and reauth accounts count as 0% left, because nothing routes to
// them. An account that has reported no reading at all is neither 0% nor 100%: it is left out of
// the share and counted, so a family of unread accounts says "unknown", not "100% left".

/** The family name as the headline says it: "Claude", not "Claude subscriptions". */
const SHORT_NAME: Readonly<Partial<Record<ProviderId, string>>> = {
  "anthropic-oauth": "Claude",
  "openai-oauth": "ChatGPT",
  "opencode-oauth": "OpenCode",
}

export function familyName(provider: string): string {
  return Object.hasOwn(SHORT_NAME, provider)
    ? (SHORT_NAME[provider as ProviderId] ?? provider)
    : providerDisplayName(provider)
}

export interface UpcomingReset {
  readonly atMs: number
  /** The instant is the router's estimate, not the provider's word: rendered "est.". */
  readonly estimated: boolean
}

export interface FamilyRunway {
  readonly provider: string
  readonly name: string
  readonly accounts: number
  /** `0..1` of the family's capacity left, or null when no account has a reading. */
  readonly left: number | null
  /** Accounts left out of `left` because they have reported nothing yet. */
  readonly unread: number
  readonly nextReset: UpcomingReset | null
}

export interface FleetRunway {
  /** Largest family first: the headline is the first one. */
  readonly families: readonly FamilyRunway[]
  /** Metered accounts in service, named so their absence from the share is not a mystery. */
  readonly metered: number
}

/** Accounts the runway is about: not switched off. */
export function inService(account: AccountView): boolean {
  return account.status !== "disabled"
}

export function isSubscription(account: AccountView): boolean {
  return account.billing === "subscription"
}

export function fleetRunway(accounts: readonly AccountView[], nowMs: number): FleetRunway {
  const byProvider = new Map<string, AccountView[]>()
  let metered = 0
  for (const account of accounts.filter(inService)) {
    if (!isSubscription(account)) {
      metered += 1
      continue
    }
    const list = byProvider.get(account.provider) ?? []
    list.push(account)
    byProvider.set(account.provider, list)
  }
  const families = [...byProvider].map(([provider, list]) => familyRunway(provider, list, nowMs))
  families.sort((a, b) => b.accounts - a.accounts || a.name.localeCompare(b.name))
  return { families, metered }
}

function familyRunway(
  provider: string,
  accounts: readonly AccountView[],
  nowMs: number,
): FamilyRunway {
  const readings = accounts
    .map((account) => capacityLeft(account, nowMs))
    .filter((left): left is number => left !== null)
  const left = readings.length === 0 ? null : readings.reduce((a, b) => a + b, 0) / readings.length
  const resets = accounts.flatMap((account) => accountResets(account, nowMs))
  resets.sort((a, b) => a.atMs - b.atMs)
  return {
    provider,
    name: familyName(provider),
    accounts: accounts.length,
    left,
    unread: accounts.length - readings.length,
    nextReset: resets[0] ?? null,
  }
}

/**
 * `0..1` left on this account, or null with no reading. Not routable now → 0: a cooling account's
 * window may read 40% used, but no request reaches it until it comes back; nor does an account only
 * a person can bring back (`needsPerson`, a lost subscription login included). Only `liveWindows`
 * count: a reading whose reset has passed belongs to a span that has since refilled.
 */
export function capacityLeft(account: AccountView, nowMs: number): number | null {
  if (account.status !== "active" || needsPerson(account, nowMs) || isHeld(account, nowMs)) {
    return 0
  }
  const used = liveWindows(account.availability?.quotaWindows ?? [], nowMs)
    .map(windowUsed)
    .filter((value): value is number => value !== null)
  if (used.length === 0) return null
  return Math.min(1, Math.max(0, 1 - Math.max(...used)))
}

/** The provider's reading, or the router's own measurement where the provider said nothing. */
export function windowUsed(window: QuotaWindowView): number | null {
  return window.utilization ?? measuredFraction(window)
}

/**
 * Every instant ahead at which this account gets capacity back. An account only a person can bring
 * back (exhausted, reauth, a refused key, a subscription login that is gone) has none: no clock
 * brings it back, whatever a stale window still says. A held account has exactly
 * one, its return (`heldUntil`): a window refilling before the hold lifts restores nothing.
 */
export function accountResets(account: AccountView, nowMs: number): readonly UpcomingReset[] {
  if (!inService(account) || needsPerson(account, nowMs)) return []
  if (isHeld(account, nowMs)) {
    const back = heldUntil(account, nowMs)
    return back === null ? [] : [back]
  }
  const out: UpcomingReset[] = []
  for (const window of account.availability?.quotaWindows ?? []) {
    const reset = futureInstant(window.resetsAt, window.resetSource, nowMs)
    if (reset !== null) out.push(reset)
  }
  return out
}

interface Hold {
  readonly iso: string | null
  readonly source: string
}

/**
 * What keeps this account out of rotation on a clock: a cooldown, and every spent window. A spent
 * window keeps blocking even after its (possibly estimated) reset passes, until a fresh snapshot
 * says otherwise: the server, not our clock, decides a window is no longer spent.
 */
function holds(account: AccountView): readonly Hold[] {
  const availability = account.availability
  const out: Hold[] = []
  if (account.status === "cooling_down") {
    out.push({
      iso: availability?.resetsAt ?? null,
      source: availability?.resetSource ?? "unknown",
    })
  }
  for (const window of availability?.quotaWindows ?? []) {
    if (window.spent) out.push({ iso: window.resetsAt, source: window.resetSource })
  }
  return out
}

/** Cooling, or active with a spent window; never an account only a person can bring back. */
export function isHeld(account: AccountView, nowMs: number): boolean {
  if (needsPerson(account, nowMs)) return false
  return holds(account).length > 0
}

/**
 * When a held account is routable again: the LATEST of its holds, because the account is back only
 * once every one has lifted. Null when it is not held, when any hold's end is unknown (no forecast
 * beats a wrong one), or when every hold is already due.
 */
export function heldUntil(account: AccountView, nowMs: number): UpcomingReset | null {
  if (!isHeld(account, nowMs)) return null
  let latest: UpcomingReset | null = null
  for (const hold of holds(account)) {
    const atMs = parseInstant(hold.iso)
    if (hold.source === "unknown" || atMs === null) return null
    if (atMs <= nowMs) continue
    const estimated = hold.source === "estimated"
    if (latest === null || atMs > latest.atMs) latest = { atMs, estimated }
    // A tie is only as certain as its least certain hold.
    else if (atMs === latest.atMs && estimated) latest = { atMs, estimated }
  }
  return latest
}

export function futureInstant(
  iso: string | null,
  source: string,
  nowMs: number,
): UpcomingReset | null {
  if (source === "unknown") return null
  const atMs = parseInstant(iso)
  if (atMs === null || atMs <= nowMs) return null
  return { atMs, estimated: source === "estimated" }
}
