import { createMemo, Show } from "solid-js"
import { Button } from "../../components/Button"
import { loginFact } from "../../lib/account-card"
import type { AccountRecoveryView } from "../../lib/api/accounts"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { formatRelative, formatTimestamp } from "../../lib/format"
import type { AccountCardHandlers } from "./AccountCard"
import styles from "./AccountCardFooter.module.scss"
import { CardActions } from "./CardActions"
import { useRecheckState } from "./recheck-state"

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
  const { result, presentation } = useRecheckState(() => props.account)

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
        {/* The linkable detail entry. */}
        <Button
          aria-label={`Open details for ${props.account.label}`}
          data-detail-open={props.account.id}
          onClick={() => props.onOpenDetail(props.account)}
          size="sm"
          tone="ghost"
        >
          Details
        </Button>
        <CardActions {...props} />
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
