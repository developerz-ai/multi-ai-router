import { createMemo, Show } from "solid-js"
import { Button } from "../../components/Button"
import { Menu } from "../../components/Menu"
import { loginFact } from "../../lib/account-card"
import type { AccountRecoveryView, RecheckResult } from "../../lib/api/accounts"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { formatRelative, formatTimestamp } from "../../lib/format"
import { useLastRecheck } from "../../lib/queries/accounts"
import type { AccountCardHandlers } from "./AccountCard"
import styles from "./AccountCardFooter.module.scss"
import { type CardActionId, overflowActions, primaryAction } from "./card-actions"
import { recoveryPresentation } from "./recovery-presentation"

export interface AccountCardFooterProps extends AccountCardHandlers {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
  readonly loginLost: boolean
  readonly loginExpiring: boolean
  readonly rechecking: boolean
  readonly testing: boolean
  readonly discovering: boolean
  readonly testOpen: boolean
  readonly onOpenTest: () => void
}

/**
 * Always visible, whatever the card's state: when the router last checked this account, how long
 * its login has left, the one press the state asks for, and everything else behind the overflow.
 * The re-check outcome lands in a pre-mounted live region, so a press is announced.
 */
export function AccountCardFooter(props: AccountCardFooterProps) {
  const last = useLastRecheck(() => props.account.id)
  const result = (): RecheckResult | null => (last.isSuccess ? (last.data ?? null) : null)
  const presentation = createMemo(() =>
    recoveryPresentation(
      {
        requestedAt: props.account.availability?.lastCheckedAt ?? null,
        recovery: props.account.availability?.recovery,
      },
      result(),
    ),
  )
  const primary = createMemo(() =>
    primaryAction(props.account, props.provider, props.loginLost, props.loginExpiring),
  )
  const busy = (id: CardActionId) =>
    (id === "recheck" && props.rechecking) ||
    (id === "test" && props.testing) ||
    (id === "discover" && props.discovering)

  const run = (id: CardActionId) => {
    const account = props.account
    switch (id) {
      case "connect":
        return props.onConnect(account)
      case "recheck":
        return props.onRecheck(account.id)
      case "test":
        return props.onOpenTest()
      case "discover":
        return props.onDiscoverModels(account.id)
      case "edit":
        return props.onEdit(account)
      case "enable":
        return props.onEnable(account)
      case "disable":
        return props.onDisable(account)
      case "delete":
        return props.onDelete(account)
    }
  }

  const login = createMemo(() => loginFact(props.account, props.nowMs))

  return (
    <footer class={styles.footer}>
      <div class={styles.facts}>
        <p class={styles.line}>
          <Show fallback="Not checked yet" when={presentation().requestedAt}>
            {(at) => (
              <span title={formatTimestamp(at())}>Checked {formatRelative(at(), props.nowMs)}</span>
            )}
          </Show>
          <Show when={login()}>
            {(fact) => (
              <>
                <span aria-hidden="true"> · </span>
                <span class={styles[fact().tone]} title={fact().title}>
                  {fact().text}
                </span>
              </>
            )}
          </Show>
        </p>
        {/* Pre-mounted: a `role="status"` inserted together with its text announces unreliably. */}
        <p class={styles.line} role="status">
          <Show when={result()?.checkInProgress}>Authentication check in progress. </Show>
          <Show when={presentation().recovery}>
            {(recovery) => (
              <>
                {recoveryMessage(recovery().state)}
                <Show when={Date.parse(recovery().nextAllowedAt) > props.nowMs}>
                  {" "}
                  · next check after {formatTimestamp(recovery().nextAllowedAt)}
                </Show>
              </>
            )}
          </Show>
        </p>
      </div>

      <div class={styles.actions}>
        <Button
          aria-expanded={primary().id === "test" ? (props.testOpen ? "true" : "false") : undefined}
          busy={busy(primary().id)}
          onClick={() => run(primary().id)}
          size="sm"
          tone={primary().id === "connect" || primary().id === "edit" ? "primary" : "neutral"}
        >
          {primary().label}
        </Button>
        <Menu
          items={overflowActions(props.account, props.provider, primary().id).map((action) => ({
            ...action,
            disabled: action.disabled === true || busy(action.id),
            onSelect: () => run(action.id),
          }))}
          label={`More actions for ${props.account.label}`}
        />
      </div>
    </footer>
  )
}

function recoveryMessage(state: AccountRecoveryView["state"]): string {
  switch (state) {
    case "pending":
      return "Recovery pending"
    case "issued":
      return "Recovery attempt reserved — awaiting outcome"
    case "succeeded":
      return "Recovery attempt succeeded"
    case "failed":
      return "Recovery attempt failed"
    case "uncertain":
      return "Recovery outcome uncertain"
    case "cancelled":
      return "Recovery cancelled"
  }
}
