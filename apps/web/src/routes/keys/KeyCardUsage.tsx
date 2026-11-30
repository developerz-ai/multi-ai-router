import { createUniqueId } from "solid-js"
import { UsageCell } from "../../components/UsageCell"
import { formatCost } from "../../lib/format"
import { TABLE_USAGE_WINDOW_LABEL } from "../../lib/queries/table-usage"
import type { UsageRowSummary } from "../../lib/usage-index"
import styles from "./KeyCardUsage.module.scss"

export interface KeyCardUsageProps {
  readonly keyName: string
  readonly usage: UsageRowSummary
  readonly bucket: "hour" | "day"
  readonly loading: boolean
}

/**
 * The key's week: trend and request count, then spend. Metered (solid swatch) and notional
 * (hatched swatch) sit side by side and are never summed — notional is attributed spend on a
 * flat-fee subscription, and a total would report money that was never billed.
 *
 * `data-geometry="key-cost"` is the hook the layout gate measures: the widest figure the fleet can
 * produce must stay inside the card. `data-loaded` appears only once usage has resolved, so the
 * gate measures real figures rather than the "—" placeholders.
 */
export function KeyCardUsage(props: KeyCardUsageProps) {
  const captionId = createUniqueId()
  return (
    <section aria-labelledby={captionId} class={styles.root}>
      <h4 class={styles.caption} id={captionId}>
        Usage · {TABLE_USAGE_WINDOW_LABEL}
      </h4>
      <UsageCell
        bucket={props.bucket}
        label={`Requests per ${props.bucket} for key ${props.keyName}`}
        loading={props.loading}
        usage={props.usage}
      />
      <dl
        class={styles.spend}
        data-geometry="key-cost"
        data-loaded={props.loading ? undefined : "true"}
      >
        <div class={styles.spendRow}>
          <dt class={styles.label} title="Real money, from a priced model.">
            <span aria-hidden="true" class={styles.metered} />
            metered
          </dt>
          <dd class={styles.figure}>{figure(props.loading, props.usage.costMetered)}</dd>
        </div>
        <div class={styles.spendRow}>
          <dt
            class={styles.label}
            title="Attributed spend on a subscription account. Not billed, and never added to metered."
          >
            <span aria-hidden="true" class={styles.notional} />
            notional
          </dt>
          <dd class={styles.figure}>{figure(props.loading, props.usage.costNotional)}</dd>
        </div>
      </dl>
    </section>
  )
}

/** A pending query prints "—", never "$0.00": zero is a measurement and would make a busy key look idle. */
function figure(loading: boolean, amount: number): string {
  return loading ? "—" : formatCost(amount)
}
