import { StatTile } from "../../components/StatTile"
import type { UsageSummary } from "../../lib/api/usage"
import { formatCount, formatMillis, formatPercent } from "../../lib/format"
import { latencyNote, requestsNote } from "../../lib/usage-headline"
import { UsageFold } from "./UsageFold"
import { UsageSpendTile } from "./UsageSpendTile"
import styles from "./UsageTiles.module.scss"

/**
 * The headline: four tiles — requests, spend, errors, latency — and under them, folded, the quieter
 * measures that used to be tiles of their own (tokens, unpriced attempts). Attempts, router
 * overhead and time to first byte moved into the four tiles' sub-lines rather than off the page.
 *
 * **Metered and notional spend are shown apart and never summed** (`UsageSpendTile`).
 */
export function UsageTiles(props: {
  readonly data: UsageSummary
  /** See `UsageFold`. */
  readonly kept: Set<string>
}) {
  const totals = () => props.data.totals
  const unpriced = () => totals().unpriced.attempts
  const promptTokens = () =>
    totals().tokensIn + totals().cacheReadTokens + totals().cacheWriteTokens

  return (
    <>
      <section aria-label="Headline figures" class={styles.tiles}>
        <StatTile
          label="Requests"
          note={requestsNote(totals())}
          value={formatCount(totals().requests)}
        />
        <UsageSpendTile
          metered={totals().costMetered}
          notional={totals().costNotional}
          unpriced={unpriced()}
        />
        {/* The share is of attempts, not requests: a request that failed over and then succeeded
            still spent a failed attempt, and the panel below takes these apart by remedy. */}
        <StatTile
          label="Error rate"
          note={`${formatCount(totals().errors)} of ${formatCount(totals().attempts)} attempts`}
          value={formatPercent(totals().errors, totals().attempts)}
        />
        {/* `formatMillis` throughout: an unread reading is `—`, never "0 ms" — a perfect overhead
            nobody measured is the opposite of "no data in this window". */}
        <StatTile
          label="Latency p95"
          note={latencyNote(totals())}
          value={formatMillis(totals().latencyP95Ms)}
        />
      </section>

      {/* Folded (E shows four tiles): the unpriced count, the one of these that can make a spend
          figure short, is also said on the Spend tile whenever it is above 0. */}
      <UsageFold hint="tokens, unpriced attempts" kept={props.kept} summary="More figures">
        <section aria-label="Tokens and pricing" class={styles.measures}>
          {/* Tokens are the one measure a subscription spends without a bill moving. Input counts
            every prompt token the upstream read — uncached plus cache reads and writes, which the
            router stores apart — and the note says how much of it the cache served. */}
          <StatTile
            label="Input tokens"
            note={`${formatCount(totals().cacheReadTokens)} from cache · ${formatPercent(totals().cacheReadTokens, promptTokens())} hit rate`}
            value={formatCount(promptTokens())}
          />
          <StatTile
            label="Output tokens"
            note="Generated, reasoning included"
            value={formatCount(totals().tokensOut)}
          />
          {/* Attempts the price table could not price: their spend is in neither figure. A dash
            when the window predates measurement, never 0 — "0 unpriced" would claim a clean bill
            nobody checked. The dash is a string: `StatTile` reads an absent value as loading. */}
          <StatTile
            label="Unpriced attempts"
            note={
              unpriced() === null
                ? "Not measured for this window"
                : "No price on file — not in either spend figure"
            }
            value={formatUnpriced(unpriced())}
          />
        </section>
      </UsageFold>
    </>
  )
}

/** A dash for a window nobody measured; `formatCount(null)` does not exist, and 0 would be a claim. */
function formatUnpriced(attempts: number | null): string {
  return attempts === null ? "—" : formatCount(attempts)
}
