import { createEffect, createMemo, onCleanup, Show } from "solid-js"
import { Badge } from "../../components/Badge"
import { Button } from "../../components/Button"
import { describeBalance } from "../../lib/account-balance"
import { bindingReset, describeHero } from "../../lib/account-card"
import { formatModelAliases } from "../../lib/account-models"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { formatAbsolute, formatCost, formatCount, formatTimestamp } from "../../lib/format"
import {
  describeLoginExpiry,
  isSubscriptionLogin,
  subscriptionBadge,
} from "../../lib/subscription-login"
import type { UsageRowSummary } from "../../lib/usage-index"
import { isVendAccount } from "../../lib/vend-status"
import styles from "./AccountDetail.module.scss"
import { AccountModels } from "./AccountModels"
import { AccountTestNow } from "./AccountTestNow"
import { credentialHint, credentialLabel } from "./account-cells"
import { PlanBadge } from "./PlanBadge"
import { VendAccountFacts } from "./VendAccountFacts"
import { WindowLanes } from "./WindowLanes"

export interface AccountDetailProps {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
  readonly usage: UsageRowSummary
  readonly usageBucket: "hour" | "day"
  readonly usageLoading: boolean
  readonly discoveringIds: ReadonlySet<string>
  readonly recheckingIds: ReadonlySet<string>
  readonly testingIds: ReadonlySet<string>
  /** True when a subscription login is gone or the status asks for reauth. */
  readonly loginLost: boolean
  readonly onClose: () => void
  readonly onConnect: (account: AccountView) => void
  readonly onRecheck: (id: string) => void
  readonly onTest: (input: { id: string; model: string; confirmed?: boolean }) => void
  readonly onDiscoverModels: (id: string) => void
}

/**
 * The account detail sheet. The list stays mounted behind it: a direct `?account=<id>` URL opens
 * the pane over the same Accounts screen, and dismissing it returns to that list with focus on the
 * card that opened it.
 *
 * Below 1280px it is a full-screen sheet with its own close control; above it is a side pane.
 * Escape works anywhere in the sheet; Tab is kept inside it. The list keeps its own Enter/J/K
 * meaning, so those keys are handled by the route, never here.
 */
export function AccountDetail(props: AccountDetailProps) {
  let closeButton: HTMLButtonElement | undefined
  let panel: HTMLDivElement | undefined

  const accountId = createMemo(() => props.account.id)
  createEffect(
    () => accountId(),
    (id) => {
      if (id) closeButton?.focus({ preventScroll: true })
    },
  )

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault()
      props.onClose()
      return
    }
    if (event.key !== "Tab" || panel === undefined) return
    const focusable = [
      ...panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ]
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  }

  // Document-level while the sheet is open: Escape works wherever the operator is, and a click in
  // the list must not leave focus behind the scrim.
  document.addEventListener("keydown", onKeyDown)
  onCleanup(() => document.removeEventListener("keydown", onKeyDown))

  const account = () => props.account
  const balance = () => describeBalance(account().balance, props.nowMs)
  const hero = () => describeHero({ account: account(), loginLost: props.loginLost }, props.nowMs)
  const login = () => describeLoginExpiry(account(), props.nowMs)
  const needsReconnect = () => props.loginLost || login().kind === "expired"
  const canReauth = () =>
    isSubscriptionLogin(account()) ? needsReconnect() : account().status === "needs_reauth"
  // A trust tag carries the instant it describes. Reported stays quiet; estimated and unknown say
  // so with their timestamp, which is the detail pane's job the card deliberately omits.
  const reset = () =>
    bindingReset(
      account(),
      (account().availability?.quotaWindows ?? []).filter((w) => w.spent),
    )

  return (
    <div class={styles.layer} data-account-detail>
      {/* Decorative: the close control in the sheet is the accessible way out. */}
      <div aria-hidden="true" class={styles.scrim} onClick={props.onClose} />
      <div
        aria-label={`Account details: ${account().label}`}
        aria-modal="true"
        class={styles.sheet}
        ref={panel}
        role="dialog"
      >
        <header class={styles.header}>
          <div class={styles.heading}>
            <h2 class={styles.title}>{account().label}</h2>
            <div class={styles.badges}>
              <span data-geometry="detail-plan-badge">
                <PlanBadge account={account()} provider={props.provider} />
              </span>
              <Badge tone={hero().kind === "topup" ? "danger" : "neutral"}>{hero().headline}</Badge>
            </div>
          </div>
          <Button
            aria-label="Close account details"
            class={styles.close}
            onClick={props.onClose}
            ref={closeButton}
            size="sm"
            tone="neutral"
          >
            Close
          </Button>
        </header>

        <div class={styles.body}>
          {/* The status sentence, not a bare status word. */}
          <p class={styles.sentence} data-status-sentence>
            {hero().detail}
          </p>

          <section aria-label="Actions" class={styles.actions}>
            <Show when={canReauth()}>
              <Button onClick={() => props.onConnect(account())} tone="primary">
                {isSubscriptionLogin(account()) ? "Reconnect" : "Re-authorize"}
              </Button>
            </Show>
            <Button
              busy={props.recheckingIds.has(account().id)}
              onClick={() => props.onRecheck(account().id)}
              tone={hero().kind === "topup" ? "primary" : "neutral"}
            >
              Re-check now
            </Button>
            <Show when={!isVendAccount(account())}>
              <AccountTestNow
                accountId={account().id}
                accountLabel={account().label}
                busy={props.testingIds.has(account().id)}
                layout="inline"
                nowMs={props.nowMs}
                onTest={props.onTest}
                transport={props.provider?.transport}
              />
            </Show>
          </section>

          <Show fallback={<VendAccountFacts {...props} />} when={!isVendAccount(account())}>
            <section class={styles.section}>
              <h3>Quota windows</h3>
              <Show
                fallback={<p class={styles.empty}>No quota windows reported for this account.</p>}
                when={(account().availability?.quotaWindows ?? []).length > 0}
              >
                <WindowLanes
                  owner={account().label}
                  status={account().status}
                  windows={account().availability?.quotaWindows ?? []}
                  nowMs={props.nowMs}
                />
              </Show>
              <Show when={hero().countdown && reset().atMs !== null}>
                <p class={styles.countdown} data-countdown>
                  {hero().headline} · back at {formatAbsolute(reset().atMs ?? 0)}
                  <Show when={reset().source !== "provider-reported"}> ({reset().source})</Show>
                </p>
              </Show>
            </section>

            <section class={styles.section}>
              <h3>Traffic and spend</h3>
              <Show fallback={<span class={styles.empty}>—</span>} when={!props.usageLoading}>
                <dl class={styles.facts}>
                  <dt>Requests</dt>
                  <dd>
                    {formatCount(props.usage.requests)} / {props.usageBucket}
                  </dd>
                  <dt>Metered spend</dt>
                  <dd data-geometry="detail-metered" title="Real money, from a priced model.">
                    {formatCost(props.usage.costMetered)}
                  </dd>
                  <dt>Notional spend</dt>
                  <dd
                    data-geometry="detail-notional"
                    title="Attributed spend on a subscription. Not billed; never added to metered."
                  >
                    {formatCost(props.usage.costNotional)}
                  </dd>
                  <dt>Errors</dt>
                  <dd>{formatCount(props.usage.errors)}</dd>
                </dl>
              </Show>
              <dl class={styles.facts}>
                <dt>Balance</dt>
                <dd data-balance title={balance().title}>
                  {balance().text}
                </dd>
              </dl>
            </section>

            <section class={styles.section}>
              <h3>Login and credential</h3>
              <dl class={styles.facts}>
                <dt>Credential</dt>
                <dd title={credentialHint(account(), props.provider)}>
                  {credentialLabel(account(), props.provider)}
                </dd>
                <dt>Plan</dt>
                <dd>{subscriptionBadge(account().credential ?? null) ?? "—"}</dd>
                <dt>Login</dt>
                <dd>{login().text}</dd>
                <Show when={login().expiresAtMs !== null}>
                  <dt>Login expires</dt>
                  <dd>{formatAbsolute(login().expiresAtMs ?? 0)}</dd>
                </Show>
                <dt>Last checked</dt>
                <dd>{formatTimestamp(account().availability?.lastCheckedAt ?? null)}</dd>
              </dl>
            </section>

            <section class={styles.section}>
              <h3>Routing</h3>
              <dl class={styles.facts}>
                <dt>Weight</dt>
                <dd>{account().weight}</dd>
                <dt>Priority</dt>
                <dd>{account().priority}</dd>
                <dt>Billing</dt>
                <dd>{account().billing}</dd>
                <dt>Base URL</dt>
                <dd>{account().baseUrl ?? "default"}</dd>
                <dt>Dialect</dt>
                <dd>{account().dialect ?? "provider default"}</dd>
                <dt>Created</dt>
                <dd>{formatTimestamp(account().createdAt)}</dd>
                <dt>Last used</dt>
                <dd>{formatTimestamp(account().lastUsedAt)}</dd>
              </dl>
            </section>

            <section class={styles.section}>
              <h3>Models and aliases</h3>
              <AccountModels
                accountId={account().id}
                busy={props.discoveringIds.has(account().id)}
                discover={false}
                models={account().supportedModels}
                onDiscover={props.onDiscoverModels}
                transport={props.provider?.transport}
              />
              <Show when={account().modelAliases !== null}>
                <dl class={styles.facts}>
                  <dt>Aliases</dt>
                  <dd class={styles.mono}>{formatModelAliases(account().modelAliases ?? null)}</dd>
                </dl>
              </Show>
            </section>

            <section class={styles.section}>
              <h3>Proxy access</h3>
              <dl class={styles.facts}>
                <dt>Config directory</dt>
                <dd class={styles.mono}>{account().configDir ?? "provisioned by the router"}</dd>
                <dt>Base URL</dt>
                <dd class={styles.mono}>{account().baseUrl ?? "router default"}</dd>
                <dt>Dialect</dt>
                <dd>{account().dialect ?? "provider default"}</dd>
              </dl>
            </section>
          </Show>
        </div>
      </div>
    </div>
  )
}
