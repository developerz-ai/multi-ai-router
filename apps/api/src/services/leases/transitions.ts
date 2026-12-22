import type { VendAccountState } from "@multi-ai-router/core"
import type { AccountRepository, AccountRow, VendAccountRepository } from "@multi-ai-router/db"
import type { VendCooling, VendKey } from "./cooling"
import type { VendNotifier } from "./notify"
import { type ReportVerdict, vendStateOf } from "./state"

/**
 * The vend state machine's writes, in one place: an app's report, a refill, a re-test and a
 * cooldown running out all move an account through here, so every transition is durable where it
 * must be, announced to apps and the operator, and never overwrites the operator's `disabled`.
 *
 * `exhausted` and `needs_reauth` are durable (`accounts.status`, written under a status guard);
 * `cooling_down` is a clock in process (`cooling.ts`). Each names its exit
 * (docs/plans/2026/12/06/101-key-vending/overview.md): refill probe or the bounded re-test, an
 * operator re-key, the clock.
 */

export interface VendTransitionDeps {
  readonly accounts: Pick<AccountRepository, "findById" | "updateStatusWhen">
  readonly vendAccounts: Pick<VendAccountRepository, "park">
  readonly cooling: VendCooling
  readonly notifier: VendNotifier
  readonly now: () => Date
}

export interface VendStateNow {
  readonly state: VendAccountState
  readonly resetAt?: Date
}

/** What the account reads as after `row`, with its cooldown. */
function stateOf(deps: VendTransitionDeps, row: AccountRow): VendStateNow {
  const now = deps.now()
  const coolingUntil = deps.cooling.until(row, now)
  const state = vendStateOf(
    {
      status: row.status,
      hasCredential: row.authMaterial !== null,
      ...(coolingUntil === undefined ? {} : { coolingUntil }),
    },
    now,
  )
  return state === "cooling_down" && coolingUntil !== undefined
    ? { state, resetAt: coolingUntil }
    : { state }
}

/**
 * Applies an app's report to the account that held the leased key, and says what it now reads as.
 * `undefined`: the key was replaced meanwhile, so the verdict is about a key nobody holds.
 */
export async function applyReport(
  deps: VendTransitionDeps,
  account: AccountRow,
  verdict: ReportVerdict,
): Promise<VendStateNow | undefined> {
  if (verdict.kind === "cooling_down") {
    const held = await deps.accounts.findById(account.id)
    if (held?.authMaterial !== account.authMaterial) return undefined
    // Only a ready account cools: a durable block already speaks louder than a rate limit.
    const current = stateOf(deps, held)
    if (current.state !== "ready" && current.state !== "cooling_down") return current
    deps.cooling.set(held, verdict.until)
    await deps.notifier.announce({
      accountId: account.id,
      label: account.label,
      state: "cooling_down",
      resetAt: verdict.until,
      cause: "report",
    })
    return { state: "cooling_down", resetAt: verdict.until }
  }

  const from: AccountRow["status"][] =
    verdict.kind === "exhausted"
      ? ["active", "cooling_down"]
      : ["active", "cooling_down", "exhausted"]
  const moved = await deps.vendAccounts.park({
    id: account.id,
    authMaterial: account.authMaterial,
    from,
    to: verdict.kind,
    now: deps.now(),
  })
  if (moved === undefined) {
    const current = (await deps.accounts.findById(account.id)) ?? account
    if (current.authMaterial !== account.authMaterial) return undefined
    // Already there, or `disabled`: nothing changed, so nothing is announced.
    return stateOf(deps, current)
  }
  deps.cooling.clear(moved)
  await deps.notifier.announce({
    accountId: moved.id,
    label: moved.label,
    state: verdict.kind,
    cause: "report",
  })
  return stateOf(deps, moved)
}

/** `exhausted` → `active`: a refill read, the bounded re-test, or the operator's re-check. */
export async function markReady(
  deps: VendTransitionDeps,
  accountId: string,
  cause: "refill" | "retest" | "operator",
): Promise<boolean> {
  const moved = await deps.accounts.updateStatusWhen(accountId, ["exhausted"], "active", deps.now())
  if (moved === undefined) return false
  deps.cooling.clear(moved)
  await deps.notifier.announce({ accountId, label: moved.label, state: "ready", cause })
  return true
}

/**
 * "Re-check now": the operator says try it again, whichever wall it is — a stored `exhausted` or the
 * in-process cooldown. Whether it cleared `exhausted`.
 */
export async function operatorRecheck(
  deps: VendTransitionDeps,
  accountId: string,
): Promise<boolean> {
  if (await markReady(deps, accountId, "operator")) return true
  const row = await deps.accounts.findById(accountId)
  if (row !== undefined && deps.cooling.until(row, deps.now()) !== undefined) {
    deps.cooling.clear(row)
    await announceReady(deps, row, "operator")
  }
  return false
}

/**
 * An operator replaced the key, or enabled the account. The leases a new key ended are why a healthy
 * account is announced too.
 */
export async function operatorEdited(deps: VendTransitionDeps, accountId: string): Promise<void> {
  const row = await deps.accounts.findById(accountId)
  if (row !== undefined) await announceReady(deps, row, "operator")
}

/** A cooldown ran out. A replaced key's says nothing about the key the account holds now. */
export async function cooldownExpired(deps: VendTransitionDeps, key: VendKey): Promise<void> {
  const row = await deps.accounts.findById(key.id)
  if (row?.authMaterial === key.authMaterial) await announceReady(deps, row, "cooldown_expired")
}

/** Apps hear `account.ready` if nothing, durable or cooling, still holds the account. */
async function announceReady(
  deps: VendTransitionDeps,
  row: AccountRow,
  cause: "cooldown_expired" | "operator",
): Promise<void> {
  if (stateOf(deps, row).state !== "ready") return
  await deps.notifier.announce({ accountId: row.id, label: row.label, state: "ready", cause })
}
