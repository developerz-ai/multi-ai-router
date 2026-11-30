import { createMemo, For, Show } from "solid-js"
import { Button } from "../../components/Button"
import { StatusDot } from "../../components/StatusDot"
import type { AccountView, PoolMemberView } from "../../lib/api/types"
import { formatAbsolute } from "../../lib/format"
import { describeQuotaWindows, parseInstant } from "../../lib/quota-windows"
import { describeReset } from "../../lib/reset-countdown"
import { AccountRecheck } from "../accounts/AccountRecheck"
import styles from "./MemberChip.module.scss"

export interface MemberPopoverProps {
  readonly id: string
  readonly member: PoolMemberView
  /** Undefined until the accounts read lands; the member row alone still names the status. */
  readonly account: AccountView | undefined
  readonly nowMs: number
  readonly rechecking: boolean
  readonly onRecheck: (accountId: string) => void
  readonly onReconnect: (accountId: string) => void
}

/**
 * Everything the chip's one line leaves out: every quota window with its countdown, local time and
 * trust, the account-level reset for a cooling member, and the two actions that act on what this
 * shows — Re-check now and, for a lost login, Reconnect.
 */
export function MemberPopover(props: MemberPopoverProps) {
  const windows = createMemo(() =>
    describeQuotaWindows(
      { status: props.member.status, windows: props.account?.availability?.quotaWindows ?? [] },
      props.nowMs,
    ),
  )
  const accountReset = createMemo(() => {
    const availability = props.account?.availability
    return describeReset(
      {
        status: props.member.status,
        resetsAt: parseInstant(availability?.resetsAt ?? null),
        resetSource: availability?.resetSource ?? "unknown",
      },
      props.nowMs,
    )
  })
  const accountResetAt = () => parseInstant(props.account?.availability?.resetsAt ?? null)

  return (
    <section aria-label={`${props.member.label} quota`} class={styles.popover} id={props.id}>
      <div class={styles.popoverHead}>
        <span class={styles.popoverName}>{props.member.label}</span>
        <StatusDot status={props.member.status} />
      </div>

      <Show when={props.member.status === "cooling_down"}>
        <p class={styles.popoverLine}>
          Back {accountReset().text}
          <Show when={accountReset().countdown !== null ? accountResetAt() : null}>
            {(at) => <> · {formatAbsolute(at())}</>}
          </Show>
          <Show when={accountReset().qualifier === "estimated"}> (estimated)</Show>
        </p>
      </Show>
      <Show when={props.member.status === "exhausted"}>
        <p class={styles.popoverLine}>Needs top-up — no reset to wait for.</p>
      </Show>
      <Show when={props.member.status === "needs_reauth"}>
        <div class={styles.popoverLine}>
          <Button
            onClick={() => props.onReconnect(props.member.accountId)}
            size="sm"
            tone="primary"
          >
            Reconnect
          </Button>
        </div>
      </Show>

      <Show
        fallback={<p class={styles.popoverMuted}>No quota window reported yet.</p>}
        when={windows().length > 0}
      >
        <ul class={styles.windows}>
          <For each={windows()}>
            {(window) => (
              <li class={styles.window}>
                <span class={styles.windowLabel} title={window.title}>
                  {window.label}
                </span>
                <span class={styles.windowFigure}>{window.utilizationText} used</span>
                <span class={styles.windowReset}>
                  {window.reset.text}
                  <Show when={window.resetsAtMs}>{(at) => <> · {formatAbsolute(at())}</>}</Show>
                </span>
                {/* Every row says its trust, so no one row reads as the certain one; reported is
                    written quietly and a guess is not. */}
                <span
                  class={window.resetLabel === "reported" ? styles.trustQuiet : styles.trustLoud}
                >
                  {window.resetLabel}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <AccountRecheck
        accountId={props.member.accountId}
        busy={props.rechecking}
        lastCheckedAt={props.account?.availability?.lastCheckedAt ?? null}
        nowMs={props.nowMs}
        onRecheck={props.onRecheck}
        recovery={props.account?.availability?.recovery}
      />
    </section>
  )
}
