import type { AccountBalanceRepository } from "@multi-ai-router/db"
import { httpDriver } from "../../providers"
import type { CredentialCipher } from "../crypto/cipher"
import { type FetchLike, type RoutableAccount, runAttempt } from "../dataplane"
import { DEFAULT_LISTING_MAX_BYTES, readJsonCapped } from "./capped-json"

/**
 * **Ask one Account's upstream what prepaid balance it holds.** One GET, one credential, one answer,
 * for the providers that declare a balance endpoint (`ProviderDriver.balanceRead`). No provider is
 * named here. Beside `plan-quota.ts` because it is the same kind of work — a free read off the
 * request path, through `runAttempt` so its headers and credential handling are a real request's —
 * but its answer is a stored snapshot, not a routing signal.
 *
 * **A failed read says nothing about the Account** and erases nothing: the last snapshot stays, and
 * its `fetched_at` ages until the console calls it stale. `reason` is a classification signal or a
 * stable code, never a response body, so no credential an upstream echoes can reach a log.
 */

export type BalanceReadOutcome =
  | { readonly kind: "read" }
  /** Nothing to read here: not a failure. */
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }

export interface BalanceReadDeps {
  readonly cipher: Pick<CredentialCipher, "decrypt">
  /** Bounds the one outbound call — the same ceiling a normal attempt gets. */
  readonly timeoutMs: number
  readonly fetch: FetchLike
  readonly balances: Pick<AccountBalanceRepository, "replaceSnapshot">
  readonly now: () => Date
  /** Ceiling on the reading's body (`MODEL_LISTING_MAX_BYTES`). Default 8 MB. */
  readonly maxResponseBytes?: number
}

/**
 * Whether the sweep asks this Account at all: a provider with a balance endpoint this Account's
 * credential may be sent to. `disabled` is the operator's own switch and a `needs_reauth` key is
 * known dead, and an Account holding no credential has nothing to present. `exhausted` is asked:
 * its balance is exactly what the operator wants to see.
 */
export function isBalanceReadable(account: RoutableAccount): boolean {
  const { status } = account.snapshot
  if (status === "disabled" || status === "needs_reauth" || account.authMaterial === null)
    return false
  return (httpDriver(account.snapshot.provider)?.balanceRead?.url(account.driver) ?? null) !== null
}

/**
 * `signal` is the sweep's: an aborted sweep releases the upstream call and writes nothing. The
 * snapshot is stamped when the request starts, so a slow answer never outranks a reading a later
 * request already stored (`replaceSnapshot` keeps the newer stamp).
 */
export async function readBalance(
  deps: BalanceReadDeps,
  account: RoutableAccount,
  signal?: AbortSignal,
): Promise<BalanceReadOutcome> {
  const driver = httpDriver(account.snapshot.provider)
  const url = driver?.balanceRead?.url(account.driver) ?? null
  if (driver === null || driver.balanceRead === undefined || url === null)
    return { kind: "skipped", reason: "balance:no-endpoint" }

  const startedAt = deps.now()
  try {
    const outcome = await runAttempt({
      plan: {
        account,
        driver,
        dialect: driver.resolveDialect(account.driver),
        url,
        // A balance read names no model. `runAttempt` never reads this field.
        upstreamModel: "",
      },
      method: "GET",
      clientHeaders: new Headers(),
      body: null,
      fetch: deps.fetch,
      cipher: deps.cipher,
      timeoutMs: deps.timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    })

    if (outcome.kind === "admission-refused")
      return { kind: "skipped", reason: "balance:admission-refused" }
    if (outcome.kind === "failure") {
      return {
        kind: "failed",
        reason: outcome.classification?.signal ?? `attempt:${outcome.failure.kind}`,
      }
    }

    const body = await readJsonCapped(
      outcome.response,
      deps.maxResponseBytes ?? DEFAULT_LISTING_MAX_BYTES,
    )
    const amounts = driver.balanceRead.read(body.ok ? body.value : undefined)
    if (amounts === null) return { kind: "failed", reason: "balance:unreadable" }
    // A well-formed answer naming no currency at all states no balance: nothing to store.
    if (amounts.length === 0) return { kind: "skipped", reason: "balance:none-stated" }
    if (signal?.aborted === true) return { kind: "skipped", reason: "balance:aborted" }
    await deps.balances.replaceSnapshot(account.id, amounts, startedAt)
    return { kind: "read" }
  } catch {
    // A credential that will not decrypt, a store error. One account's fault must not end the
    // sweep, and an exception's text (a driver's bound parameters, say) must never reach a log.
    return { kind: "failed", reason: "balance:read-error" }
  }
}
