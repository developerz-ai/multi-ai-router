import { createMemo, For, Show } from "solid-js"
import { Badge } from "../../components/Badge"
import { Button } from "../../components/Button"
import { Menu } from "../../components/Menu"
import { isRoutableNow } from "../../lib/account-status"
import type { AccountView, PoolView } from "../../lib/api/types"
import { type OrderedMember, poolLayout } from "../../lib/pool-order"
import { isVendAccount, isVendPool } from "../../lib/vend-status"
import { type MemberActions, MemberChip } from "./MemberChip"
import styles from "./PoolCard.module.scss"
import { VendSection } from "./VendSection"

export interface PoolCardProps {
  readonly pool: PoolView
  readonly accounts: ReadonlyMap<string, AccountView>
  readonly nowMs: number
  readonly onEdit: (poolId: string) => void
  readonly onDelete: (poolId: string) => void
  readonly memberActions: MemberActions
}

/**
 * One pool: its policy, how many members can serve right now, and the members as chips in the
 * order the router tries them. The overflow member sits apart in the parked tray, because the
 * policy never sees it — it is only reached once every chip above is unavailable.
 */
export function PoolCard(props: PoolCardProps) {
  const layout = createMemo(() => poolLayout(props.pool, props.accounts, props.nowMs))
  // A vend member is leased, never routed: it counts in the Key vending section, not here.
  const inference = createMemo(() => props.pool.members.filter((member) => !isVendAccount(member)))
  const vend = createMemo(() => isVendPool(props.pool))
  const routable = createMemo(
    () =>
      inference().filter((member) =>
        isRoutableNow(
          member.status,
          props.accounts.get(member.accountId)?.availability?.quotaWindows,
        ),
      ).length,
  )
  const down = () => routable() === 0 && inference().length > 0
  const accountFor = (id: string) => props.accounts.get(id)

  // Chips are keyed by account id, so a poll that reorders or replaces the member objects moves a
  // chip instead of recreating it — an open menu or popover survives the refetch.
  const orderedIds = createMemo(() => layout().ordered.map((entry) => entry.member.accountId))
  const entriesById = createMemo(
    () => new Map(layout().ordered.map((entry) => [entry.member.accountId, entry] as const)),
  )
  const entryFor = (id: string) => latest(() => entriesById().get(id))

  return (
    <article
      aria-labelledby={`pool-${props.pool.id}`}
      class={styles.card}
      data-pool-id={props.pool.id}
    >
      <header class={styles.header}>
        <h2 class={styles.name} id={`pool-${props.pool.id}`}>
          {props.pool.name}
        </h2>
        <Badge tone="accent">{props.pool.policy}</Badge>
        <Show when={!vend() || inference().length > 0}>
          <span class={down() ? styles.noneRoutable : styles.routable}>
            {`${routable()} of ${inference().length} routable`}
          </span>
        </Show>
        <div class={styles.actions}>
          <Button onClick={() => props.onEdit(props.pool.id)} size="sm" tone="neutral">
            Edit
          </Button>
          <Menu
            items={[
              {
                id: "delete",
                label: "Delete…",
                tone: "danger",
                onSelect: () => props.onDelete(props.pool.id),
              },
            ]}
            label={`More actions for ${props.pool.name}`}
          />
        </div>
      </header>

      <Show fallback={<p class={styles.muted}>No members</p>} when={props.pool.members.length > 0}>
        <Show when={orderedIds().length > 0}>
          <ol aria-label="Members in routing order" class={styles.chips}>
            <For each={orderedIds()}>
              {(id) => {
                const entry = entryFor(id)
                return (
                  <MemberChip
                    account={accountFor(id)}
                    actions={props.memberActions}
                    marker={entry().marker}
                    member={entry().member}
                    nowMs={props.nowMs}
                    poolId={props.pool.id}
                  />
                )
              }}
            </For>
          </ol>
        </Show>

        <Show when={layout().parked}>
          {(parked) => (
            <section aria-label="Parked overflow" class={styles.parked}>
              <p class={styles.parkedLabel}>Overflow · held until the others are spent</p>
              <ul class={styles.chips}>
                <MemberChip
                  account={accountFor(parked().accountId)}
                  actions={props.memberActions}
                  marker="overflow"
                  member={parked()}
                  nowMs={props.nowMs}
                  poolId={props.pool.id}
                />
              </ul>
            </section>
          )}
        </Show>
      </Show>

      <Show when={vend()}>
        <VendSection nowMs={props.nowMs} poolId={props.pool.id} />
      </Show>
    </article>
  )
}

/** The current entry for one id; the last one seen while its chip is being removed. */
function latest(current: () => OrderedMember | undefined): () => OrderedMember {
  let last: OrderedMember | undefined
  return () => {
    const found = current()
    if (found !== undefined) last = found
    if (last === undefined) throw new Error("pool member chip has no data")
    return last
  }
}
