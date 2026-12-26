import { createMemo, createSignal, createUniqueId, Show } from "solid-js"
import { StatusDot } from "../../components/StatusDot"
import { describeHero } from "../../lib/account-card"
import { heroPhrase } from "../../lib/account-row"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { formatRelative, formatTimestamp } from "../../lib/format"
import { TABLE_USAGE_WINDOW_LABEL } from "../../lib/queries/table-usage"
import { isLoginExpiringSoon } from "../../lib/subscription-login"
import type { UsageRowSummary } from "../../lib/usage-index"
import { isVendAccount } from "../../lib/vend-status"
import type { AccountCardHandlers } from "./AccountCard"
import styles from "./AccountRow.module.scss"
import { isLoginLost, showsNotional } from "./account-cells"
import { CardActions } from "./CardActions"
import { PlanBadge } from "./PlanBadge"
import { RowWindows } from "./RowWindows"
import { useRecheckState } from "./recheck-state"
import { TrafficCell } from "./TrafficCell"

export interface AccountRowProps extends Omit<AccountCardHandlers, "onOpenDetail"> {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
  readonly usage: UsageRowSummary
  readonly usageBucket: "hour" | "day"
  readonly usageLoading: boolean
  readonly rechecking: boolean
  readonly testing: boolean
  readonly discovering: boolean
  readonly selected: boolean
  /** Opens the detail pane; `opener` is the row, where focus returns when the pane closes. */
  readonly onOpenDetail: (account: AccountView, opener: HTMLElement) => void
}

/** Cut at the column's edge on a wide row, or after the second line on a narrow one. */
const isCut = (name: HTMLElement) =>
  name.scrollWidth > name.clientWidth || name.scrollHeight > name.clientHeight + 1

/** A press on one of these inside the row is that control's, never the row's. */
const OWN_PRESS = "button, a, input, select, textarea, [role=menu]"

/**
 * One account as one line of the List view (#665): who it is, the card hero's headline in words,
 * its 5h and 7d windows, a week of traffic and spend, when it was last checked, and the press its
 * state asks for. Every value comes from the helper the card uses, so a row and a card cannot
 * disagree; everything else the card shows is in the detail pane a click (or Enter) opens.
 *
 * Mounted once per account id, like a card: a poll updates the words in place.
 */
export function AccountRow(props: AccountRowProps) {
  const nameId = createUniqueId()
  const [truncated, setTruncated] = createSignal(false)
  let row: HTMLElement | undefined
  let name: HTMLHeadingElement | undefined

  const loginLost = () => isLoginLost(props.account, props.provider, props.nowMs)
  const hero = createMemo(() =>
    describeHero({ account: props.account, loginLost: loginLost() }, props.nowMs),
  )
  const { presentation } = useRecheckState(() => props.account)
  const open = () => {
    if (row !== undefined) props.onOpenDetail(props.account, row)
  }

  return (
    <article
      aria-current={props.selected ? "true" : undefined}
      aria-keyshortcuts="Enter"
      aria-labelledby={nameId}
      class={styles.row}
      data-card-id={props.account.id}
      data-geometry="account-row"
      data-hero={hero().kind}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest(OWN_PRESS) !== null) return
        open()
      }}
      // Enter on the row itself opens it. The route's list grammar (useAccountDetail) answers the
      // same key for any `data-card-id`; whichever handler runs first claims the event.
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.target !== row || event.defaultPrevented) return
        event.preventDefault()
        open()
      }}
      // The whole name on focus, but only when the column cut it short.
      onFocus={() => setTruncated(name !== undefined && isCut(name))}
      ref={row}
      // Keep the opener focusable for restoration while its detail pane is open.
      tabindex={props.selected ? -1 : 0}
    >
      <div class={styles.identity}>
        <span class={styles.status}>
          <StatusDot compact status={props.account.status} />
        </span>
        <h3 class={styles.name} id={nameId} ref={name} title={props.account.label}>
          {props.account.label}
        </h3>
        <Show when={truncated()}>
          <span aria-hidden="true" class={styles.fullName}>
            {props.account.label}
          </span>
        </Show>
        <span class={styles.plan}>
          <PlanBadge account={props.account} nowMs={props.nowMs} provider={props.provider} />
        </span>
      </div>

      <div
        class={styles.headline}
        data-kind={hero().kind}
        data-row-headline
        data-tight={hero().tight ? "true" : undefined}
        title={hero().detail}
      >
        <span class={styles.phrase} data-countdown={hero().countdown ? "true" : undefined}>
          {heroPhrase(hero())}
          <Show when={hero().countdown && hero().trust === "estimated"}>
            <span class={styles.srOnly}> (estimated)</span>
          </Show>
        </span>
        <span class={styles.detail}>{hero().detail}</span>
      </div>

      <RowWindows account={props.account} heroKind={hero().kind} />

      {/* `data-loaded` marks real figures, as on the card, so a harness never reads a dash. */}
      <div
        class={styles.usage}
        data-geometry="account-cost"
        data-loaded={props.usageLoading ? undefined : "true"}
        title={`Usage · ${TABLE_USAGE_WINDOW_LABEL}`}
      >
        <Show when={!isVendAccount(props.account)}>
          <TrafficCell
            compact
            label={`Requests per ${props.usageBucket} for account ${props.account.label}`}
            loading={props.usageLoading}
            showNotional={showsNotional(props.account, props.usage)}
            usage={props.usage}
          />
        </Show>
      </div>

      <Show
        fallback={
          <span class={styles.checked} data-row-checked title="Not checked yet">
            not yet
          </span>
        }
        when={presentation().requestedAt}
      >
        {(at) => (
          <span class={styles.checked} data-row-checked title={`Checked ${formatTimestamp(at())}`}>
            {formatRelative(at(), props.nowMs)}
          </span>
        )}
      </Show>

      <div class={styles.actions} data-row-actions>
        <CardActions
          {...props}
          loginExpiring={isLoginExpiringSoon(props.account, props.nowMs)}
          loginLost={loginLost()}
          // No room for the test form in a row: the detail pane carries it.
          onOpenTest={open}
        />
      </div>
    </article>
  )
}
