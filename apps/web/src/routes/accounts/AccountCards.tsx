import { createMemo, For } from "solid-js"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { usageUnknown } from "../../lib/queries/table-usage"
import type { UsageRowSummary } from "../../lib/usage-index"
import { usageFor } from "../../lib/usage-index"
import { AccountCard, type AccountCardHandlers } from "./AccountCard"
import styles from "./AccountCard.module.scss"
import { latestById } from "./latest-by-id"

export interface AccountCardsProps extends AccountCardHandlers {
  /** Opening a card's detail pane keeps the list mounted and updates only the URL. */
  readonly onOpenDetail: (account: AccountView) => void
  readonly accounts: readonly AccountView[]
  /** The account whose detail pane is open; marks its card while the list stays mounted. */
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

/**
 * One provider's accounts as a grid of cards, keyed by id: a poll parses every account into a
 * fresh object, and iterating the objects would recreate every card — and drop an open menu or a
 * half-typed test model with it. Iterating ids keeps each card mounted and feeds it the latest one.
 */
export function AccountCards(props: AccountCardsProps) {
  const byId = createMemo(() => new Map(props.accounts.map((account) => [account.id, account])))
  const ids = createMemo(() => props.accounts.map((account) => account.id))

  return (
    <ul aria-label={props.label} class={styles.grid}>
      <For each={ids()}>
        {(id) => {
          const account = latestById(id, byId)
          return (
            <li data-selected={props.selectedId === id ? "true" : undefined}>
              <AccountCard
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
