import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js"
import { Button } from "../../components/Button"
import { StatusDot } from "../../components/StatusDot"
import { describeHero, labelSegments } from "../../lib/account-card"
import type { TestAccountInput } from "../../lib/api/accounts"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { providerDisplayName } from "../../lib/provider-display"
import { TABLE_USAGE_WINDOW_LABEL } from "../../lib/queries/table-usage"
import {
  describeLoginExpiry,
  isLoginExpiringSoon,
  isSubscriptionLogin,
} from "../../lib/subscription-login"
import type { UsageRowSummary } from "../../lib/usage-index"
import { isVendAccount } from "../../lib/vend-status"
import styles from "./AccountCard.module.scss"
import { AccountCardFacts } from "./AccountCardFacts"
import { AccountCardFooter } from "./AccountCardFooter"
import { AccountCardHero } from "./AccountCardHero"
import { AccountTestNow } from "./AccountTestNow"
import { needsLogin } from "./account-cells"
import { PlanBadge } from "./PlanBadge"
import { TrafficCell } from "./TrafficCell"
import { WindowLanes } from "./WindowLanes"

/** The presses a card hands back to the page, which owns every dialog and mutation. */
export interface AccountCardHandlers {
  readonly onRecheck: (id: string) => void
  readonly onTest: (input: TestAccountInput) => void
  readonly onDiscoverModels: (id: string) => void
  readonly onConnect: (account: AccountView) => void
  readonly onEdit: (account: AccountView) => void
  readonly onDisable: (account: AccountView) => void
  readonly onEnable: (account: AccountView) => void
  readonly onDelete: (account: AccountView) => void
  /** Opens the linkable detail pane without leaving the Accounts list. */
  readonly onOpenDetail: (account: AccountView) => void
}

export interface AccountCardProps extends AccountCardHandlers {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
  readonly usage: UsageRowSummary
  readonly usageBucket: "hour" | "day"
  readonly usageLoading: boolean
  readonly rechecking: boolean
  readonly testing: boolean
  readonly discovering: boolean
}

/**
 * One upstream account as a card: who it is, whether it serves right now (the hero), each quota
 * window on its own row, a week of traffic and spend, and one footer that always shows when it was
 * last checked and the press its state asks for. Everything the table had is here or one press
 * into the overflow menu.
 *
 * Mounted once per account id and fed the latest object through props, so a poll updates the
 * words in place and never recreates the card — an open menu, a half-typed test model or an open
 * confirm all survive it.
 */
export function AccountCard(props: AccountCardProps) {
  const nameId = createUniqueId()
  const usageId = createUniqueId()
  const [testing, setTesting] = createSignal(false)
  let testPanel: HTMLDivElement | undefined
  // Whatever pressed Test now — the footer button, or the menu trigger the menu handed focus back
  // to — gets focus again when the panel closes.
  let opener: HTMLElement | null = null
  const openTest = () => {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setTesting(true)
    testPanel?.querySelector("input")?.focus()
  }
  const closeTest = () => {
    setTesting(false)
    if (opener?.isConnected === true) opener.focus()
    opener = null
  }

  const loginLost = () =>
    needsLogin(props.account, props.provider) ||
    (isSubscriptionLogin(props.account) &&
      props.account.status !== "disabled" &&
      describeLoginExpiry(props.account, props.nowMs).kind === "expired")
  const hero = createMemo(() =>
    describeHero({ account: props.account, loginLost: loginLost() }, props.nowMs),
  )
  const windows = () => props.account.availability?.quotaWindows ?? []
  // A leased key has no windows, models or token traffic: the pool's Key vending section has it.
  const vend = () => isVendAccount(props.account)
  // Real money always; attributed spend only where this account has a subscription basis or some
  // was recorded against it. The two figures are printed apart and never added.
  const showNotional = () =>
    props.account.billing === "subscription" || props.usage.costNotional > 0

  return (
    <article
      aria-labelledby={nameId}
      class={styles.card}
      data-card-id={props.account.id}
      data-geometry="account-card"
      data-hero={hero().kind}
      tabindex="0"
    >
      <header class={styles.head}>
        <div class={styles.identity}>
          <span class={styles.status}>
            <StatusDot status={props.account.status} />
          </span>
          {/* Clamped to two lines, so the full name is on hover; the <wbr>s still choose where
              the first line breaks, and nothing can paint past the clamp into the plan badge. */}
          <h3 class={styles.name} id={nameId} title={props.account.label}>
            <For each={labelSegments(props.account.label)}>
              {(segment) => (
                <>
                  {segment}
                  <wbr />
                </>
              )}
            </For>
          </h3>
          <p class={styles.meta}>
            <span title={props.account.provider}>
              {providerDisplayName(props.account.provider)}
            </span>
            <span aria-hidden="true"> · </span>
            <span title="Share of traffic within its priority tier, and the tier itself (lower is tried first).">
              weight {props.account.weight} · priority {props.account.priority}
            </span>
          </p>
        </div>
        <span class={styles.plan}>
          <PlanBadge account={props.account} provider={props.provider} />
        </span>
      </header>

      <AccountCardHero hero={hero()} />

      <Switch
        fallback={
          <WindowLanes
            nowMs={props.nowMs}
            owner={props.account.label}
            status={props.account.status}
            windows={windows()}
          />
        }
      >
        <Match when={vend()}>
          <p class={styles.flat}>leased to apps · leases on its pool's Key vending section</p>
        </Match>
        <Match when={windows().length === 0}>
          <p class={styles.flat}>
            {props.account.billing === "metered"
              ? "metered · no quota windows"
              : "no quota windows reported"}
          </p>
        </Match>
        {/* A dead login's last readings are stale; the hero already says what to do. */}
        <Match when={hero().kind === "reauth"}>
          <p class={styles.flat}>windows unknown until reconnected</p>
        </Match>
      </Switch>

      {/* `data-loaded` marks real figures, so the layout gate never measures the placeholder. */}
      <Show when={!vend()}>
        <section
          aria-labelledby={usageId}
          class={styles.usage}
          data-geometry="account-cost"
          data-loaded={props.usageLoading ? undefined : "true"}
        >
          <h4 class={styles.caption} id={usageId}>
            Usage · {TABLE_USAGE_WINDOW_LABEL}
          </h4>
          <TrafficCell
            bucket={props.usageBucket}
            label={`Requests per ${props.usageBucket} for account ${props.account.label}`}
            loading={props.usageLoading}
            showNotional={showNotional()}
            usage={props.usage}
          />
        </section>
      </Show>

      <AccountCardFacts
        account={props.account}
        discovering={props.discovering}
        nowMs={props.nowMs}
        onDiscoverModels={props.onDiscoverModels}
        provider={props.provider}
      />

      <Show when={testing()}>
        <div class={styles.test} ref={testPanel}>
          <AccountTestNow
            accountId={props.account.id}
            accountLabel={props.account.label}
            busy={props.testing}
            nowMs={props.nowMs}
            onTest={props.onTest}
            transport={props.provider?.transport}
          />
          <Button onClick={closeTest} size="sm" tone="ghost">
            Close test
          </Button>
        </div>
      </Show>

      <AccountCardFooter
        {...props}
        loginExpiring={isLoginExpiringSoon(props.account, props.nowMs)}
        loginLost={loginLost()}
        onOpenTest={openTest}
        testOpen={testing()}
      />
      {/* Linkable detail entry: separate from the footer's action row so a card stays one tab stop
          per control and no button is nested inside another. */}
      <div style="display:flex;justify-content:flex-end;padding:0 var(--space-3) var(--space-2)">
        <Button
          aria-label={`Open details for ${props.account.label}`}
          data-detail-open={props.account.id}
          onClick={() => props.onOpenDetail(props.account)}
          size="sm"
          tone="ghost"
        >
          Details
        </Button>
      </div>
    </article>
  )
}
