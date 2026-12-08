import { createMemo, createSignal, createUniqueId, onCleanup, Show } from "solid-js"
import { Menu } from "../../components/Menu"
import { StatusDot } from "../../components/StatusDot"
import type { AccountView, PoolMemberView } from "../../lib/api/types"
import { formatAbsolute } from "../../lib/format"
import { chipSummary } from "../../lib/pool-capacity"
import { onMount } from "../../lib/solid-compat"
import { isVendAccount } from "../../lib/vend-status"
import styles from "./MemberChip.module.scss"
import { MemberPopover } from "./MemberPopover"

/** What a chip can ask the page to do. Ids only: the page looks up the latest objects itself. */
export interface MemberActions {
  readonly onOpen: (accountId: string) => void
  readonly onTest: (accountId: string) => void
  readonly onRemove: (poolId: string, accountId: string) => void
  readonly onRecheck: (accountId: string) => void
  readonly onReconnect: (accountId: string) => void
  readonly rechecking: (accountId: string) => boolean
}

export interface MemberChipProps {
  readonly poolId: string
  readonly member: PoolMemberView
  readonly account: AccountView | undefined
  /** `p1`, `2nd · w 300`, `overflow` — or null where the policy claims no rank. */
  readonly marker: string | null
  readonly nowMs: number
  readonly actions: MemberActions
}

/**
 * One account in a pool. Per **account**, never per provider: five Claude subscriptions in one
 * pool are five chips, each with its own name, status and fill.
 *
 * The chip itself opens the account. Hover or focus shows the popover with every window; Escape
 * hides it without moving focus. The overflow menu holds the rarer actions.
 */
export function MemberChip(props: MemberChipProps) {
  const popoverId = createUniqueId()
  const [hovered, setHovered] = createSignal(false)
  const [focused, setFocused] = createSignal(false)
  const [dismissed, setDismissed] = createSignal(false)
  const open = () => (hovered() || focused()) && !dismissed()
  let anchor: HTMLDivElement | undefined
  let main: HTMLButtonElement | undefined

  const summary = createMemo(() =>
    chipSummary(
      {
        status: props.member.status,
        resetsAt: props.account?.availability?.resetsAt ?? null,
        resetSource: props.account?.availability?.resetSource ?? "unknown",
      },
      props.account?.availability?.quotaWindows ?? [],
      props.nowMs,
      (epochMs) => formatAbsolute(epochMs),
    ),
  )
  // The fill is capacity in the binding window, which only an account that can serve has.
  const fill = () => {
    const current = summary()
    return current.state === "active" && current.fill !== null ? current.fill : null
  }

  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget
    if (!(next instanceof Node) || anchor === undefined || !anchor.contains(next)) setFocused(false)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !open()) return
    event.stopPropagation()
    // A focused Re-check inside the popover is about to unmount: hand focus back to the chip.
    if (anchor?.contains(document.activeElement) === true) main?.focus()
    setDismissed(true)
  }

  const reveal = (set: (value: boolean) => void) => {
    setDismissed(false)
    set(true)
  }

  // Hover and focus are tracked on the wrapper (chip and popover together), so the pointer and
  // Tab can both move onto the popover's Re-check without it closing. Listeners, not JSX handlers:
  // the wrapper is not itself a control.
  onMount(() => {
    const element = anchor
    if (element === undefined) return
    const listeners: readonly (readonly [string, (event: Event) => void])[] = [
      ["focusin", () => reveal(setFocused)],
      ["focusout", (event) => onFocusOut(event as FocusEvent)],
      ["keydown", (event) => onKeyDown(event as KeyboardEvent)],
      ["mouseenter", () => reveal(setHovered)],
      ["mouseleave", () => setHovered(false)],
    ]
    for (const [type, listener] of listeners) element.addEventListener(type, listener)
    onCleanup(() => {
      for (const [type, listener] of listeners) element.removeEventListener(type, listener)
    })
  })

  return (
    <li class={styles.chip} data-account-id={props.member.accountId}>
      <div class={styles.anchor} ref={anchor}>
        <button
          aria-describedby={open() ? popoverId : undefined}
          class={styles.main}
          data-low={summary().low && fill() !== null ? "true" : undefined}
          data-state={summary().state}
          onClick={() => props.actions.onOpen(props.member.accountId)}
          ref={main}
          type="button"
        >
          <Show when={fill() !== null}>
            <span
              aria-hidden="true"
              class={styles.fill}
              style={{ width: `${Math.round((fill() ?? 0) * 1000) / 10}%` }}
            />
          </Show>
          <span class={styles.head}>
            <StatusDot compact status={props.member.status} />
            <span class={styles.name}>{props.member.label}</span>
            <Show when={props.marker}>
              {(marker) => <span class={styles.marker}>{marker()}</span>}
            </Show>
          </span>
          <span class={styles.line}>{summary().line}</span>
        </button>
        <Show when={open()}>
          <MemberPopover
            account={props.account}
            id={popoverId}
            member={props.member}
            nowMs={props.nowMs}
            onReconnect={props.actions.onReconnect}
            onRecheck={props.actions.onRecheck}
            rechecking={props.actions.rechecking(props.member.accountId)}
          />
        </Show>
      </div>
      <Menu
        items={[
          // A vend key serves no inference, so there is no request to test it with.
          ...(isVendAccount(props.member)
            ? []
            : [
                {
                  id: "test",
                  label: "Test now",
                  onSelect: () => props.actions.onTest(props.member.accountId),
                },
              ]),
          {
            id: "edit",
            label: "Edit",
            onSelect: () => props.actions.onOpen(props.member.accountId),
          },
          {
            id: "remove",
            label: "Remove from pool…",
            tone: "danger",
            onSelect: () => props.actions.onRemove(props.poolId, props.member.accountId),
          },
        ]}
        label={`More actions for ${props.member.label}`}
      />
    </li>
  )
}
