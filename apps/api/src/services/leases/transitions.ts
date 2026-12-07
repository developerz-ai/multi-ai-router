import type { VendAccountState } from "@multi-ai-router/core"
import type { AccountRepository, AccountRow } from "@multi-ai-router/db"
import type { VendCooling } from "./cooling"
import type { VendNotifier } from "./notify"
import { type ReportVerdict, vendStateOf } from "./state"

/**
 * The vend state machine's writes, in one place: an app's report, a refill, a re-test and a
 * cooldown running out all move an account through here, so every transition is durable where it
 * must be, announced to apps and the operator, and never overwrites the operator's `disabled`.
 *
 * `exhausted` and `needs_reauth` are durable (`accounts.status`, guarded by `updateStatusWhen`);
 * `cooling_down` is a clock in process (`cooling.ts`). Each names its exit
 * (docs/plans/2026/12/06/101-key-vending/overview.md): refill probe or the bounded re-test, an
 * operator re-key, the clock.
 */

export interface VendTransitionDeps {
  readonly accounts: Pick<AccountRepository, "findById" | "updateStatusWhen">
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
  const coolingUntil = deps.cooling.until(row.id, now)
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

/** Applies an app's report to its account and says what the account now reads as. */
export async function applyReport(
  deps: VendTransitionDeps,
  account: AccountRow,
  verdict: ReportVerdict,
): Promise<VendStateNow> {
  if (verdict.kind === "cooling_down") {
    // Only a ready account cools: a durable block already speaks louder than a rate limit.
    const current = stateOf(deps, account)
    if (current.state !== "ready" && current.state !== "cooling_down") return current
    deps.cooling.set(account.id, verdict.until)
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
  const moved = await deps.accounts.updateStatusWhen(account.id, from, verdict.kind, deps.now())
  if (moved === undefined) {
    // Already there, or `disabled`: nothing changed, so nothing is announced.
    const current = (await deps.accounts.findById(account.id)) ?? account
    return stateOf(deps, current)
  }
  deps.cooling.clear(account.id)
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
  deps.cooling.clear(accountId)
  await deps.notifier.announce({ accountId, label: moved.label, state: "ready", cause })
  return true
}

/** A cooldown ran out on its own: apps hear `account.ready` if nothing durable holds it. */
export async function announceCooldownEnd(
  deps: VendTransitionDeps,
  accountId: string,
): Promise<void> {
  const row = await deps.accounts.findById(accountId)
  if (row === undefined || stateOf(deps, row).state !== "ready") return
  await deps.notifier.announce({
    accountId,
    label: row.label,
    state: "ready",
    cause: "cooldown_expired",
  })
}
