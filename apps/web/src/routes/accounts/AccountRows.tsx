import { createMemo, For } from "solid-js"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { usageUnknown } from "../../lib/queries/table-usage"
import type { UsageRowSummary } from "../../lib/usage-index"
import { usageFor } from "../../lib/usage-index"
import type { AccountCardHandlers } from "./AccountCard"
import { AccountRow } from "./AccountRow"
import styles from "./AccountRow.module.scss"
import { latestById } from "./latest-by-id"

export interface AccountRowsProps extends Omit<AccountCardHandlers, "onOpenDetail"> {
  readonly onOpenDetail: (account: AccountView, opener: HTMLElement) => void
  readonly accounts: readonly AccountView[]
  /** The account whose detail pane is open; marks its row while the list stays mounted. */
  readonly selectedId: string | null
  /** Names the list for assistive tech — one per provider group. */
  readonly label: string
  readonly nowMs: number
  readonly providerFor: (account: AccountView) => ProviderDescriptor | undefined
  readonly usage: ReadonlyMap<string, UsageRowSummary>
  readonly usageBucket: "hour" | "day"
  readonly usageLoading: boolean
  readonly usageTruncated: boolean
  readonly recheckingIds: ReadonlySet<string>
  readonly testingIds: ReadonlySet<string>
  readonly discoveringIds: ReadonlySet<string>
}

/** One provider's accounts as rows, keyed by id exactly as the card grid is (`latestById`). */
export function AccountRows(props: AccountRowsProps) {
  const byId = createMemo(() => new Map(props.accounts.map((account) => [account.id, account])))
  const ids = createMemo(() => props.accounts.map((account) => account.id))

  return (
    <ul aria-label={props.label} class={styles.list} data-geometry="account-list">
      <For each={ids()}>
        {(id) => {
          const account = latestById(id, byId)
          return (
            <li data-selected={props.selectedId === id ? "true" : undefined}>
              <AccountRow
                {...props}
                account={account()}
                discovering={props.discoveringIds.has(id)}
                provider={props.providerFor(account())}
                rechecking={props.recheckingIds.has(id)}
                selected={props.selectedId === id}
                testing={props.testingIds.has(id)}
                usage={usageFor(props.usage, id)}
                usageLoading={usageUnknown(props, id)}
              />
            </li>
          )
        }}
      </For>
    </ul>
  )
}
