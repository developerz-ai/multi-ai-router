import type { JSX } from "@solidjs/web"
import { type Accessor, createEffect, createMemo, createSignal, Show } from "solid-js"
import { Button } from "../../components/Button"
import type { ProviderGroup } from "../../lib/account-groups"
import type { AccountSort } from "../../lib/account-sort"
import {
  meteredSummary,
  mobileLanes,
  orderMobileAccounts,
  reconnectQueues,
} from "../../lib/accounts-mobile"
import type { AccountView } from "../../lib/api/types"
import type { Lane } from "../../lib/capacity-timeline"
import { fleetRunway } from "../../lib/overview-runway"
import { CapacityTimeline } from "../overview/CapacityTimeline"
import { inferenceFleet } from "../overview/inference-fleet"
import { RunwayHeadline } from "../overview/RunwayHeadline"
import styles from "./AccountsMobileList.module.scss"
import { ReconnectQueueButtons } from "./ReconnectQueueButtons"

export interface AccountsMobileListProps {
  /** The whole fleet: the runway is the fleet's, whatever the filters show. */
  readonly fleet: readonly AccountView[]
  /** What the filters let through, grouped as the desktop grid groups it. */
  readonly groups: readonly ProviderGroup[]
  readonly sort: AccountSort
  /** The countdowns' clock (each second). */
  readonly nowMs: number
  /** The order's clock (coarse): a tick redraws the lanes, it does not re-sort the list. */
  readonly orderNowMs: number
  /** Which accounts have their full card open under their lane. */
  readonly expanded: ReadonlySet<string>
  readonly onToggle: (account: AccountView) => void
  /** The last card a link opened from outside the list; the folded metered row unfolds for it. */
  readonly revealed?: { readonly id: string } | null
  /** Top up (the re-check) or Reconnect, run from the lane itself. */
  readonly onAction: (lane: Lane) => void
  /** The guided reconnect over a queue, as a desktop provider group starts it. */
  readonly onReconnectAll: (accounts: readonly AccountView[]) => void
  /** The account's full card, as the desktop grid draws it; built once, fed the live account. */
  readonly card: (account: Accessor<AccountView>) => JSX.Element
  /** Shown under the runway when the filters let nothing through. */
  readonly empty: JSX.Element
}

/**
 * The Accounts page at phone width (direction E): capacity left on top, then one lane per account
 * on the shared next-24-hours axis, in the page's order (Soonest back by default). An account that
 * needs a person carries its Top up or Reconnect as a full-width button; every account opens its
 * full card in place, so nothing the desktop grid shows is out of reach. Metered accounts with no
 * windows are one collapsed row until asked for. The runway is the fleet's, so it stays when a
 * filter matches nothing.
 */
export function AccountsMobileList(props: AccountsMobileListProps) {
  const [showMetered, setShowMetered] = createSignal(false)
  const runway = createMemo(() => fleetRunway(inferenceFleet(props.fleet), props.nowMs))
  const ordered = createMemo(() => orderMobileAccounts(props.groups, props.sort, props.orderNowMs))
  const list = createMemo(() => mobileLanes(ordered(), props.sort, props.nowMs))
  const queues = createMemo(() => reconnectQueues(props.groups))
  // A card opened from outside the list (an Overview `?recheck=` link) may sit in the folded
  // metered row: unfold it, or the card the link named is never seen nor focused. Only a reveal
  // does this: an operator who hid the row keeps it hidden while opening other cards.
  createEffect(
    () => props.revealed,
    (revealed) => {
      if (revealed && list().metered.lanes.some((lane) => lane.account.id === revealed.id)) {
        setShowMetered(true)
      }
    },
  )

  const details = (lane: Accessor<Lane>) => {
    const account = () => lane().account
    const open = () => props.expanded.has(account().id)
    return (
      <div class={styles.details}>
        <Button
          aria-expanded={open() ? "true" : "false"}
          class={styles.toggle}
          data-phone-toggle
          onClick={() => props.onToggle(account())}
          size="sm"
          tone="ghost"
        >
          {open() ? "Hide details" : "Details"}
          <span class={styles.srOnly}> for {account().label}</span>
        </Button>
        <Show when={open()}>{props.card(account)}</Show>
      </div>
    )
  }

  return (
    <div class={styles.root} data-geometry="accounts-phone">
      <Show when={props.fleet.length > 0}>
        <RunwayHeadline nowMs={props.nowMs} runway={runway()} />
      </Show>
      <Show fallback={props.empty} when={props.groups.length > 0}>
        <ReconnectQueueButtons
          class={styles.reconnect}
          expiring={queues().expiring}
          onReconnectAll={props.onReconnectAll}
          reconnectable={queues().reconnectable}
        />
        <CapacityTimeline
          disclosed={showMetered() ? [list().metered] : []}
          disclosure={
            <Show when={list().metered.lanes.length > 0}>
              <div class={styles.metered}>
                <span>{meteredSummary(list().metered.lanes.length)}</span>
                <Button
                  aria-expanded={showMetered() ? "true" : "false"}
                  onClick={() => setShowMetered(!showMetered())}
                >
                  {showMetered() ? "Hide" : "Show"}
                </Button>
              </div>
            </Show>
          }
          groups={[list().lanes]}
          laneExtra={details}
          mode="day"
          nowMs={props.nowMs}
          onAction={props.onAction}
        />
      </Show>
    </div>
  )
}
