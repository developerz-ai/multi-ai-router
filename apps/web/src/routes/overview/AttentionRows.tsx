import { A } from "@solidjs/router"
import { For, Show } from "solid-js"
import { StatusDot } from "../../components/StatusDot"
import { cx } from "../../lib/cx"
import type { AttentionRow } from "../../lib/overview-attention"
import styles from "./AttentionRows.module.scss"
import { keyedList } from "./keyed"

export interface AttentionRowsProps {
  readonly rows: readonly AttentionRow[]
}

/**
 * What only a person can bring back, one compact row per account, directly under the runway.
 *
 * This replaces Overview's red banner without demoting it: a reauth or exhausted row keeps the
 * danger edge and tint the banner had, so an exhausted account is still a red line on the
 * dashboard, not a status three screens deep. The quiet rows (a login nearing expiry, a refused
 * key) share the shape in the warning tone. Renders nothing when nothing needs a person. Keyed by
 * account id: the rows are rebuilt on each clock tick, and a focused button must stay on its own
 * account when a row above it comes or goes.
 */
export function AttentionRows(props: AttentionRowsProps) {
  const rows = keyedList(
    () => props.rows,
    (row) => row.account.id,
  )
  return (
    <Show when={props.rows.length > 0}>
      <ul aria-label="Needs a person" class={styles.list}>
        <For each={rows.ids()}>
          {(id) => {
            const entry = rows.latest(id)
            return (
              <li class={cx(styles.row, entry().urgent ? styles.urgent : styles.quiet)}>
                <StatusDot compact status={entry().account.status} />
                <span class={styles.name}>{entry().account.label}</span>
                <span class={styles.text}>{entry().text}</span>
                <span class={styles.meta}>
                  <Show when={entry().pools.length > 0}>
                    <span class={styles.metaItem}>in {entry().pools.join(", ")}</span>
                  </Show>
                  <span class={styles.metaItem}>
                    {entry().routable.inPools} of {entry().routable.total} routable
                  </span>
                  <Show when={entry().keyReach > 0}>
                    <span class={styles.metaItem}>
                      {entry().keyReach} key{entry().keyReach === 1 ? "" : "s"} can reach it
                    </span>
                  </Show>
                </span>
                <A class={styles.action} href={entry().action.href}>
                  {entry().action.label}
                  <span class={styles.srOnly}> {entry().account.label}</span>
                </A>
              </li>
            )
          }}
        </For>
      </ul>
    </Show>
  )
}
