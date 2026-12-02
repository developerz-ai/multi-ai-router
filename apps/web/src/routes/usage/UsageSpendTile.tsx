import { Show } from "solid-js"
import { formatCost, formatCount } from "../../lib/format"
import styles from "./UsageSpendTile.module.scss"

export interface UsageSpendTileProps {
  readonly metered: number
  readonly notional: number
  /**
   * Attempts the price table could not price; their spend is in neither figure. Above 0 it is said
   * here, on the tile, because it is the reason the figure may be short; null or 0 says nothing.
   */
  readonly unpriced?: number | null
}

/**
 * Spend, as two figures in one tile and never one: estimated metered (solid key) beside notional
 * (hatched key). "Estimated" because the figure is priced by the router's price table, not read
 * off a provider invoice. Metered is money someone was billed; notional is spend attributed to a flat-fee
 * subscription, where the invoice does not move when the number does. Adding them produces a
 * figure nobody will ever be charged, so the label says "never summed" where a total would sit.
 *
 * Shaped like `StatTile` (label, figures, note) so the four headline tiles read as one row.
 */
export function UsageSpendTile(props: UsageSpendTileProps) {
  return (
    <div aria-busy="false" class={styles.tile}>
      <span class={styles.label}>Spend · never summed</span>
      <dl class={styles.figures}>
        <div class={styles.figure}>
          <dt class={styles.name}>
            <span aria-hidden="true" class={styles.solid} />
            estimated metered
          </dt>
          <dd class={styles.value}>{formatCost(props.metered)}</dd>
        </div>
        <div class={styles.figure}>
          <dt class={styles.name}>
            <span aria-hidden="true" class={styles.hatched} />
            notional
          </dt>
          <dd class={styles.value}>{formatCost(props.notional)}</dd>
        </div>
      </dl>
      <span class={styles.note}>
        Metered is estimated pay-as-you-go spend; notional is subscription use at list price
      </span>
      <Show when={(props.unpriced ?? 0) > 0}>
        <span class={styles.unpriced}>
          {formatCount(props.unpriced ?? 0)} unpriced attempt{props.unpriced === 1 ? "" : "s"} — in
          neither figure
        </span>
      </Show>
    </div>
  )
}
