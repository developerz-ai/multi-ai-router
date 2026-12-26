import { createMemo, createUniqueId, For, Show } from "solid-js"
import { QueryBoundary } from "../../components/QueryBoundary"
import { Skeleton } from "../../components/Skeleton"
import { type Column, Table } from "../../components/Table"
import { statusPresentation } from "../../lib/account-status"
import type { LeaseView, VendAccountStatus } from "../../lib/api/vend"
import { cx } from "../../lib/cx"
import { formatTimestamp } from "../../lib/format"
import { loadedData } from "../../lib/loaded"
import { useLeases, useVendStatus } from "../../lib/queries/vend"
import {
  describeVendReset,
  formatLeaseCount,
  formatVendBalance,
  leaseReportedLabel,
  vendReadySummary,
  vendResetAbsolute,
  vendStateLabel,
  vendStateStatus,
} from "../../lib/vend-status"
import styles from "./VendSection.module.scss"

export interface VendSectionProps {
  readonly poolId: string
  readonly nowMs: number
}

/**
 * Key vending for one pool: which keys an app can lease right now, and who leased what.
 *
 * The admin API never returns a leased key, so nothing here could show one. A cooling key shows
 * its reset as an absolute time and a countdown; an exhausted one says "needs top-up" and never
 * counts down, because no clock brings it back.
 */
export function VendSection(props: VendSectionProps) {
  const headingId = createUniqueId()
  const status = useVendStatus(() => props.poolId)
  const leases = useLeases(() => props.poolId)

  return (
    <section aria-labelledby={headingId} class={styles.root} data-vend-pool={props.poolId}>
      <header class={styles.header}>
        <h3 class={styles.title} id={headingId}>
          Key vending
        </h3>
        <Show when={loadedData(status)}>
          {(view) => <span class={styles.summary}>{vendReadySummary(view().accounts)}</span>}
        </Show>
      </header>

      <QueryBoundary
        errorTitle="Key vending status could not be loaded"
        loading={<Skeleton height="3rem" />}
        query={status}
      >
        {(view) => (
          <ul aria-label="Vend accounts" class={styles.accounts}>
            <For each={view().accounts}>
              {(row) => <VendAccountRow nowMs={props.nowMs} row={row} />}
            </For>
          </ul>
        )}
      </QueryBoundary>

      <QueryBoundary
        errorTitle="Recent leases could not be loaded"
        loading={<Skeleton height="4rem" />}
        query={leases}
      >
        {(rows) => (
          <Table
            caption="Recent leases"
            columns={LEASE_COLUMNS}
            emptyMessage="No key leased yet."
            rowId={(lease) => lease.id}
            rows={rows()}
          />
        )}
      </QueryBoundary>
    </section>
  )
}

function VendAccountRow(props: { readonly row: VendAccountStatus; readonly nowMs: number }) {
  const presentation = createMemo(() => statusPresentation(vendStateStatus(props.row.state)))
  const reset = createMemo(() => describeVendReset(props.row, props.nowMs))
  return (
    <li class={styles.account} data-vend-account={props.row.accountId} data-state={props.row.state}>
      <span class={styles.state} title={presentation().hint}>
        <span
          aria-hidden="true"
          class={cx(styles.dot, presentation().fill === "hollow" && styles.hollow)}
          style={{ "--dot-color": `var(${presentation().token})` }}
        />
        {vendStateLabel(props.row.state)}
      </span>
      <span class={styles.label} title={props.row.label}>
        {props.row.label}
      </span>
      <span
        class={reset().kind === "needs_topup" ? styles.topUp : styles.reset}
        data-kind={reset().kind}
      >
        {reset().text}
        <Show when={vendResetAbsolute(reset())}>
          {(absolute) => <span class={styles.absolute}> · {absolute()}</span>}
        </Show>
      </span>
      <span class={styles.figure}>{formatLeaseCount(props.row.activeLeases)}</span>
      <span class={styles.figure} title="The last balance the refill probe read.">
        balance {formatVendBalance(props.row.balance)}
      </span>
    </li>
  )
}

const LEASE_COLUMNS: readonly Column<LeaseView>[] = [
  { id: "account", header: "Account", cell: (lease) => lease.accountLabel },
  { id: "key", header: "Router key", cell: (lease) => lease.routerKeyName },
  { id: "issued", header: "Issued", cell: (lease) => formatTimestamp(lease.issuedAt) },
  { id: "expires", header: "Expires", cell: (lease) => formatTimestamp(lease.expiresAt) },
  { id: "released", header: "Released", cell: (lease) => formatTimestamp(lease.releasedAt) },
  {
    id: "reported",
    header: "Reported",
    cell: (lease) => (
      <span title={lease.detail ?? undefined}>{leaseReportedLabel(lease.reportedState)}</span>
    ),
  },
  { id: "active", header: "Active", cell: (lease) => (lease.active ? "yes" : "no") },
]
