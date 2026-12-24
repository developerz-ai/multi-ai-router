import type { AccountBilling } from "@multi-ai-router/core"
import type { UsageGroupRow, UsageHistoryRepository } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { fromMicros, toMicros } from "../usage-report/measures"
import { DAY_MS } from "../usage-report/period"
import { createSummaryCache } from "./summary-cache"
import { resolveWindow } from "./window"

/**
 * What one router key used since the UTC day began, per provider: `usage` in `GET /v1/providers`.
 *
 * The sums are the usage summary's own (`UsageHistoryRepository.breakdown` by account, under a key
 * filter), so a key holder and the operator read the same figures.
 *
 * **The window is the whole UTC day, never "until now".** A whole day is read from the daily
 * tables, which every usage flush updates in its own transaction and whose unique index leads with
 * `(day, api_key_id)`: the few rows of this key. A day cut at the present is a partial one, summed
 * from every key's receipts of the day.
 *
 * **It never fails or holds up the listing.** A store that is down or slow is a `null` and a log
 * line. The listing is not charged to the key's rate limit, so a poll must not be a query either:
 * one read per key is open at a time, and its answer is reused for `cacheMs`.
 */

export interface KeyDayUsage {
  /** The UTC midnight it counts from. */
  readonly since: Date
  /** Only the providers the key used. */
  readonly byProvider: ReadonlyMap<string, ProviderUsage>
}

export interface ProviderUsage {
  /** Client requests, each counted once, at the provider that ended it. */
  readonly requests: number
  /** Uncached prompt, both cache halves and output, over every attempt on this provider. */
  readonly tokens: number
  /**
   * Metered spend in US dollars. A flat plan spends nothing here: what it would have cost is another
   * number, never summed with this one. `null` when a metered attempt has no known price.
   */
  readonly costUsd: number | null
}

/** `null` when the store could not say in time. Never rejects. */
export type KeyDayReader = (keyId: string) => Promise<KeyDayUsage | null>

/** The two facts of an account the fold needs, off the warm catalog. */
interface UsedAccount {
  readonly id: string
  readonly billing: AccountBilling
  readonly driver: { readonly provider: string }
}

export interface KeyDayReaderDeps {
  /** Built with a statement timeout of `timeoutMs`, so an abandoned read ends in Postgres too. */
  readonly history: Pick<UsageHistoryRepository, "withSnapshot">
  readonly catalog: { accounts(): readonly UsedAccount[] }
  readonly now: () => Date
  readonly cacheMs: number
  /** Waiting for a pooled connection included, which a statement timeout does not bound. */
  readonly timeoutMs: number
  readonly logger: Pick<Logger, "warn">
}

export function createKeyDayReader(deps: KeyDayReaderDeps): KeyDayReader {
  const cache = createSummaryCache<KeyDayUsage>(deps.cacheMs, deps.now)

  const load = async (keyId: string, since: Date): Promise<KeyDayUsage> => {
    const day = { from: since, to: new Date(since.getTime() + DAY_MS) }
    const rows = await deps.history.withSnapshot((history) =>
      history.breakdown(day, "accountId", undefined, { apiKeyIds: [keyId] }),
    )
    return { since, byProvider: foldByProvider(rows, deps.catalog.accounts()) }
  }

  return async (keyId) => {
    const { from: since } = resolveWindow({ window: "today" }, deps.now())
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer within ${deps.timeoutMs} ms`)),
        deps.timeoutMs,
      )
    })
    try {
      // The day is in the key: a cached yesterday is never told as today.
      const read = cache.read(`${keyId} ${since.toISOString()}`, () => load(keyId, since))
      return await Promise.race([read, late])
    } catch (error) {
      deps.logger.warn("key usage unavailable, the provider listing answers without it", {
        component: "usage",
        keyId,
        error,
      })
      return null
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * One key's account rows as provider totals. Pure. A row of no account, or of an account deleted
 * since, names no provider any more and is left out.
 */
export function foldByProvider(
  rows: readonly UsageGroupRow[],
  accounts: readonly UsedAccount[],
): ReadonlyMap<string, ProviderUsage> {
  const byId = new Map(accounts.map((account) => [account.id, account]))
  const totals = new Map<string, { requests: number; tokens: number; micros: bigint | null }>()
  for (const row of rows) {
    const account = row.id === null ? undefined : byId.get(row.id)
    if (account === undefined) continue
    const total = totals.get(account.driver.provider) ?? { requests: 0, tokens: 0, micros: 0n }
    total.requests += row.requests
    total.tokens += row.tokensIn + row.cacheReadTokens + row.cacheWriteTokens + row.tokensOut
    // `null` attempts is "not measured", which is no more a known price than a counted one.
    const priced = account.billing !== "metered" || row.unpriced.attempts === 0
    total.micros = priced && total.micros !== null ? total.micros + toMicros(row.costMetered) : null
    totals.set(account.driver.provider, total)
  }
  return new Map(
    [...totals].map(([provider, { requests, tokens, micros }]) => [
      provider,
      { requests, tokens, costUsd: micros === null ? null : Number(fromMicros(micros)) },
    ]),
  )
}
