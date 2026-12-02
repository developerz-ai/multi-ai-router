import { type Accessor, createMemo, createSignal, type JSX, Show } from "solid-js"
import { Button } from "../../components/Button"
import type { AccountSort } from "../../lib/account-sort"
import { meteredSummary, mobileAccounts } from "../../lib/accounts-mobile"
import type { AccountView } from "../../lib/api/types"
import type { Lane } from "../../lib/capacity-timeline"
import { fleetRunway } from "../../lib/overview-runway"
import { CapacityTimeline } from "../overview/CapacityTimeline"
import { RunwayHeadline } from "../overview/RunwayHeadline"
import styles from "./AccountsMobileList.module.scss"

export interface AccountsMobileListProps {
  /** The whole fleet: the runway is the fleet's, whatever the filters show. */
  readonly fleet: readonly AccountView[]
  /** What the filters let through, in no particular order. */
  readonly shown: readonly AccountView[]
  readonly sort: AccountSort
  readonly nowMs: number
  /** Which accounts have their full card open under their lane. */
  readonly expanded: ReadonlySet<string>
  readonly onToggle: (account: AccountView) => void
  /** Top up (the re-check) or Reconnect, run from the lane itself. */
  readonly onAction: (lane: Lane) => void
  /** The account's full card, as the desktop grid draws it; built once, fed the live account. */
  readonly card: (account: Accessor<AccountView>) => JSX.Element
}

/**
 * The Accounts page at phone width (direction E): capacity left on top, then one lane per account
 * on the shared next-24-hours axis, in the page's order (Soonest back by default). An account that
 * needs a person carries its Top up or Reconnect as a full-width button; every account opens its
 * full card in place, so nothing the desktop grid shows is out of reach. Metered accounts with no
 * windows are one collapsed row until asked for.
 */
export function AccountsMobileList(props: AccountsMobileListProps) {
  const [showMetered, setShowMetered] = createSignal(false)
  const runway = createMemo(() => fleetRunway(props.fleet, props.nowMs))
  const list = createMemo(() => mobileAccounts(props.shown, props.sort, props.nowMs))
  const groups = () =>
    showMetered() && list().metered.lanes.length > 0
      ? [list().lanes, list().metered]
      : [list().lanes]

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
      <RunwayHeadline nowMs={props.nowMs} runway={runway()} />
      <CapacityTimeline
        groups={groups()}
        laneExtra={details}
        mode="day"
        nowMs={props.nowMs}
        onAction={props.onAction}
      />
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
    </div>
  )
}
