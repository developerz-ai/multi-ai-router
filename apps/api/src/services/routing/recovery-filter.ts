import { findSpentWindow, isWindowSpent, windowCoversModel } from "./quota"
import type { AccountSnapshot } from "./types"

export function hasRecoveryPermit(account: AccountSnapshot): boolean {
  return account.recovery?.state === "issued" && account.recovery.localAvailable === true
}
export function recoveryIsGated(account: AccountSnapshot): boolean {
  const state = account.recovery?.state
  return state !== undefined && state !== "succeeded" && state !== "cancelled"
}
/**
 * Background turns (keepalive, idle probe) stay off an account only while its recovery may still
 * have a call on the wire. Mirrors the durable `background-account-eligibility.ts` predicate.
 */
export function recoveryBlocksBackground(account: AccountSnapshot, now: Date): boolean {
  const recovery = account.recovery
  if (recovery === undefined) return false
  if (recovery.state === "issued") return true
  return (
    (recovery.state === "failed" || recovery.state === "uncertain") &&
    recovery.nextAllowedAt.getTime() > now.getTime()
  )
}
/**
 * Whether only a new probe brings this account back, so the router opens one itself
 * (`dataplane/recovery-probe.ts`). Two holds are of that kind, on an account nothing else holds out
 * (usable status, no breaker clock still running, no spent window):
 *
 * - a `failed` or `uncertain` recovery, which gates every request;
 * - an expired cooldown with no recovery gating it, whether the account never had one or its last one
 *   settled (`succeeded`, `cancelled`). A client's request would probe it, but a half-open account
 *   ranks behind every healthy one, so in a pool with a healthy member that request never arrives.
 *
 * A recovery's own `nextAllowedAt` bounds both, so a sweep never probes faster than it allows. A spent
 * window or a running clock is left to that clock: probing through it would spend a request the
 * provider already said it will refuse.
 */
export function recoveryAwaitsProbe(
  account: AccountSnapshot,
  now: Date,
  threshold: number,
): boolean {
  const recovery = account.recovery
  if (recovery?.state === "pending" || recovery?.state === "issued") return false
  if (recovery !== undefined && recovery.nextAllowedAt.getTime() > now.getTime()) return false
  if (!recoveryIsGated(account)) {
    if (account.status !== "cooling_down" || account.health.cooldownUntil === undefined)
      return false
    if (account.health.cooldownReason === "credential-rejected") return false
  }
  if (account.status !== "active" && account.status !== "cooling_down") return false
  const until = account.health.cooldownUntil
  if (until !== undefined && until.getTime() > now.getTime()) return false
  return findSpentWindow(account, now, threshold) === null
}
/**
 * Nothing holds this account out of rotation right now: overlaid status `active`, no breaker clock
 * running, no spent window, and no recovery generation still gating it. An operator re-check of
 * such an account has nothing to recover, so it publishes a settled generation instead of a probe
 * permit that would gate every request but one (plan 101, 03.1).
 */
export function accountIsLiveHealthy(
  account: AccountSnapshot,
  now: Date,
  threshold: number,
): boolean {
  if (account.status !== "active" || recoveryIsGated(account)) return false
  const until = account.health.cooldownUntil
  if (until !== undefined && until.getTime() > now.getTime()) return false
  return findSpentWindow(account, now, threshold) === null
}
/**
 * Only the exact captured persisted evidence may be bypassed by the designated permit. A model
 * family's window counts only for a model it meters (`quota.ts`, `windowCoversModel`).
 */
export function recoveryAllowsQuota(
  account: AccountSnapshot,
  now: Date,
  threshold: number,
  model?: string,
): boolean {
  if (!hasRecoveryPermit(account)) return false
  return (account.quotaWindows ?? []).every(
    (window) =>
      !windowCoversModel(window.window, model) ||
      !isWindowSpent(window, now, threshold) ||
      (window.revision !== undefined &&
        account.recovery?.quotaRevisions[window.window] === window.revision),
  )
}
