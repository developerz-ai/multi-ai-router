import type { AccountRepository, AccountRow, VendAccountRepository } from "@multi-ai-router/db"
import { providerIsVend } from "../../providers"
import { createAccountTurns } from "../accounts/connect/turns"
import type { VendCooling } from "./cooling"
import type { VendNotifier, VendStateNow } from "./notify"
import { type ReportVerdict, vendStateOf } from "./state"

/**
 * The vend state machine's writes, in one place: an app's report, a refill, a re-test, an
 * operator's edit and a cooldown running out all move an account through here, so every transition
 * is durable where it must be, announced to apps and the operator, and never overwrites the
 * operator's `disabled`.
 *
 * `exhausted` and `needs_reauth` are durable (`accounts.status`, written under a status guard);
 * `cooling_down` is a clock in process (`cooling.ts`). Each names its exit
 * (docs/plans/2026/12/06/101-key-vending/overview.md): refill probe or the bounded re-test, an
 * operator re-key, the clock.
 *
 * **One at a time per account**, from the first read to the event, so apps hear verdicts in the
 * order they took effect. What ends a lease takes a turn too, so a report on a lease released
 * meanwhile moves nothing. In process is enough: one replica vends by design. A turn awaits database
 * statements and nothing else, each under the pool's deadline; a balance is read before its turn,
 * and issuing a lease takes none.
 */

export interface VendTransitionDeps {
  readonly accounts: Pick<AccountRepository, "findById" | "updateStatusWhen">
  readonly vendAccounts: Pick<VendAccountRepository, "park">
  readonly cooling: VendCooling
  readonly notifier: VendNotifier
  readonly now: () => Date
}

/**
 * Applies an app's report to the account that held the leased key, and says what it now reads as.
 * `undefined`: the key was replaced meanwhile, so the verdict is about a key nobody holds.
 */
export type ApplyReport = (
  account: AccountRow,
  verdict: ReportVerdict,
) => Promise<VendStateNow | undefined>

export interface VendTransitions {
  /** Runs what ends a lease: a release, or a report with the `applyReport` it is handed. */
  endLease<T>(accountId: string, work: (applyReport: ApplyReport) => Promise<T>): Promise<T>
  /**
   * `exhausted` → `active`: a refill read or the bounded re-test. The verdict was reached before its
   * turn, on `judged`'s key, and moves nothing once another took that key's place.
   */
  markReady(judged: AccountRow, cause: "refill" | "retest"): Promise<boolean>
  /**
   * "Re-check now": the operator says try it again, whichever wall it is — a stored `exhausted` or
   * the in-process cooldown. Whether it cleared `exhausted`.
   */
  operatorRecheck(accountId: string): Promise<boolean>
  /** Runs an operator's edit of any account; a new key or an enable is told to the apps. */
  operatorEdit<T>(accountId: string, update: () => Promise<T>): Promise<T>
  /** A cooldown ran out. */
  cooldownExpired(accountId: string): Promise<void>
  /** The account is deleted: its cooldown goes too. */
  accountRemoved(accountId: string): Promise<void>
}

export function createVendTransitions(deps: VendTransitionDeps): VendTransitions {
  const { accounts, vendAccounts, cooling, notifier, now } = deps
  const turns = createAccountTurns()

  /** What the account reads as after `row`, with its cooldown. */
  const stateOf = (row: AccountRow): VendStateNow => {
    const at = now()
    const coolingUntil = cooling.until(row, at)
    const state = vendStateOf(
      {
        status: row.status,
        hasCredential: row.authMaterial !== null,
        ...(coolingUntil === undefined ? {} : { coolingUntil }),
      },
      at,
    )
    return state === "cooling_down" && coolingUntil !== undefined
      ? { state, resetAt: coolingUntil }
      : { state }
  }

  /** Apps hear `account.ready`, unless something, durable or cooling, still holds the account. */
  const announceReady = async (row: AccountRow | undefined, cause: string): Promise<void> => {
    if (row === undefined || stateOf(row).state !== "ready") return
    // One that is over but whose timer has not run would say it a second time.
    cooling.clear(row.id)
    await notifier.announce(row, { state: "ready" }, cause)
  }

  const applyReport: ApplyReport = async (account, verdict) => {
    const { id, authMaterial } = account
    if (verdict.kind !== "cooling_down") {
      const from: AccountRow["status"][] = ["active", "cooling_down"]
      if (verdict.kind === "needs_reauth") from.push("exhausted")
      const moved = await vendAccounts.park({
        id,
        authMaterial,
        from,
        to: verdict.kind,
        now: now(),
      })
      if (moved !== undefined) {
        cooling.clear(id)
        await notifier.announce(moved, { state: verdict.kind }, "report")
        return { state: verdict.kind }
      }
    }

    const held = await accounts.findById(id)
    if (held?.authMaterial !== authMaterial) return undefined
    const current = stateOf(held)
    // Already there, or `disabled`: nothing changed, so nothing is announced.
    if (verdict.kind !== "cooling_down") return current
    // Only a ready account cools: a durable block already speaks louder than a rate limit.
    if (current.state !== "ready" && current.state !== "cooling_down") return current
    cooling.set(held, verdict.until)
    const cooled = { state: "cooling_down", resetAt: verdict.until } as const
    await notifier.announce(held, cooled, "report")
    return cooled
  }

  const markReady = async (id: string, cause: string, judgedKey?: string | null) => {
    const moved = await accounts.updateStatusWhen(id, ["exhausted"], "active", now(), judgedKey)
    await announceReady(moved, cause)
    return moved !== undefined
  }

  /** Whichever comes first, a cooldown's timer or an operator, ends it and says so. */
  const endCooldown = async (id: string, cause: "cooldown_expired" | "operator") => {
    const row = await accounts.findById(id)
    const running = row !== undefined && cooling.until(row, now()) !== undefined
    // Only an operator ends one that is running. To a timer it is a newer one, with its own timer.
    if (running && cause !== "operator") return
    if (cooling.clear(id)) await announceReady(row, cause)
  }

  const operatorEdit = async <T>(id: string, update: () => Promise<T>): Promise<T> => {
    const before = await accounts.findById(id)
    if (before === undefined || !providerIsVend(before.provider)) return update()
    try {
      return await update()
    } finally {
      // Read, not taken from the result: an update may commit and then fail on its audit row.
      const after = await accounts.findById(id)
      // A new key is told even if the old one was healthy: its leases ended.
      if (after?.authMaterial !== before.authMaterial || after?.status !== before.status)
        await announceReady(after, "operator")
    }
  }

  return {
    endLease: (id, work) => turns.take(id, () => work(applyReport)),
    markReady: (judged, cause) =>
      turns.take(judged.id, () => markReady(judged.id, cause, judged.authMaterial)),
    operatorRecheck: (id) =>
      turns.take(id, async () => {
        if (await markReady(id, "operator")) return true
        await endCooldown(id, "operator")
        return false
      }),
    operatorEdit: (id, update) => turns.take(id, () => operatorEdit(id, update)),
    cooldownExpired: (id) => turns.take(id, () => endCooldown(id, "cooldown_expired")),
    accountRemoved: (id) => turns.take(id, async () => void cooling.clear(id)),
  }
}
