import type { AccountBalanceRepository, AccountRow } from "@multi-ai-router/db"
import type { CredentialCipher } from "../crypto/cipher"
import type { FetchLike } from "../dataplane/types"
import { readJsonCapped } from "../models/capped-json"

/**
 * **Ask a vend account's platform what balance it holds** — one GET to `base_url + balance.path`
 * with the account's own key, the way the profile says to present it. A GET only: a probe never
 * spends credit. The reading is stored in `account_balances` under the profile's field name, so
 * the console's balance line and the status endpoint read it like any other balance.
 *
 * `reason` is a stable code, never a response body: a platform echoing the key back in an error
 * must not reach a log through here.
 */

export type BalanceProbe =
  | { readonly kind: "read"; readonly balance: number }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string }

export interface BalanceProbeDeps {
  readonly cipher: Pick<CredentialCipher, "decrypt">
  readonly fetch: FetchLike
  readonly balances: Pick<AccountBalanceRepository, "replaceSnapshot">
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly now: () => Date
}

export async function probeVendBalance(
  deps: BalanceProbeDeps,
  row: AccountRow,
  signal: AbortSignal,
): Promise<BalanceProbe> {
  const balance = row.vendProfile?.balance
  if (balance === undefined || row.vendProfile === null) return skip("no_balance_profile")
  if (row.baseUrl === null || row.authMaterial === null) return skip("incomplete_account")

  const key = deps.cipher.decrypt(row.authMaterial)
  const url = `${row.baseUrl.replace(/\/+$/, "")}${balance.path}`
  const value = row.vendProfile.authScheme === "bearer" ? `Bearer ${key}` : key
  const fetchedAt = deps.now()
  let response: Response
  try {
    response = await deps.fetch(
      new Request(url, {
        method: "GET",
        headers: { [row.vendProfile.authHeader]: value, accept: "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs)]),
      }),
    )
  } catch (error) {
    // The name only: a network error's message can quote the request line.
    return fail(`network:${error instanceof Error ? error.name : "error"}`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return fail(`http_${response.status}`)
  }
  const body = await readJsonCapped(response, deps.maxResponseBytes)
  if (!body.ok) return fail(body.reason)
  const available = fieldOf(body.value, balance.field)
  if (available === undefined) return fail("field_missing")

  await deps.balances.replaceSnapshot(row.id, [{ currency: balance.field, available }], fetchedAt)
  return { kind: "read", balance: available }
}

function fieldOf(value: unknown, field: string): number | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const raw: unknown = Object.getOwnPropertyDescriptor(value, field)?.value
  const parsed = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined
}

const skip = (reason: string): BalanceProbe => ({ kind: "skipped", reason })
const fail = (reason: string): BalanceProbe => ({ kind: "failed", reason })
