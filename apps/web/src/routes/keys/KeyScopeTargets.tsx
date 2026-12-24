import { For, Show } from "solid-js"
import { StatusDot } from "../../components/StatusDot"
import type { AccountView, PoolView } from "../../lib/api/types"
import { cx } from "../../lib/cx"
import styles from "./KeyFormDialog.module.scss"

export interface KeyScopeTargetsProps {
  readonly options: readonly (PoolView | AccountView)[]
  readonly selected: readonly string[]
  readonly onToggle: (id: string) => void
  /** One more fact beside an account's status, or under a pool's members. */
  readonly detail?: (option: PoolView | AccountView) => string | null
  /** On a page the list is as long as it is; in a dialog (the default) it scrolls by itself. */
  readonly fullLength?: boolean
}

const isPool = (option: PoolView | AccountView): option is PoolView => "members" in option

/**
 * A target is a real button: a labelled, focusable control with a pressed state, not
 * a checkbox whose label is the only hit target. Tab, Space and Enter all work, and
 * focus-visible draws a ring independent of the selected indicator. Pools show their
 * member status and explicit accounts their own status, so a selection that cannot
 * route is visible before the save warning.
 */
export function KeyScopeTargets(props: KeyScopeTargetsProps) {
  return (
    <ul class={cx(styles.list, props.fullLength === true && styles.fullLength)}>
      <For each={props.options}>
        {(option) => (
          <li>
            <button
              aria-pressed={props.selected.includes(option.id) ? "true" : "false"}
              class={cx(styles.tile, !isPool(option) && styles.line)}
              onClick={() => props.onToggle(option.id)}
              onKeyDown={(event) => {
                const direction =
                  event.key === "ArrowRight" || event.key === "ArrowDown"
                    ? 1
                    : event.key === "ArrowLeft" || event.key === "ArrowUp"
                      ? -1
                      : 0
                if (direction === 0) return
                event.preventDefault()
                const index = props.options.findIndex((item) => item.id === option.id)
                const next = (index + direction + props.options.length) % props.options.length
                const buttons = event.currentTarget
                  .closest("ul")
                  ?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")
                buttons?.[next]?.focus()
              }}
              type="button"
            >
              <span class={styles.tileLabel}>
                <span class={styles.indicator} aria-hidden="true" />
                {isPool(option) ? option.name : option.label}
              </span>
              <Show
                when={isPool(option) ? option : undefined}
                fallback={
                  <span class={styles.facts}>
                    <Show when={props.detail?.(option)}>
                      {(detail) => <span class={styles.members}>{detail()}</span>}
                    </Show>
                    <span class={styles.status}>
                      <StatusDot status={(option as AccountView).status} />
                    </span>
                  </span>
                }
              >
                {(pool) => (
                  <>
                    <span class={styles.members}>
                      {pool().members.length} member
                      {pool().members.length === 1 ? "" : "s"}
                    </span>
                    <For each={pool().members}>
                      {(member) => (
                        <span class={styles.chip}>
                          {member.label} <StatusDot status={member.status} />
                        </span>
                      )}
                    </For>
                    <Show when={pool().members.length === 0}>
                      <span class={styles.emptyMembers}>No members yet</span>
                    </Show>
                    <Show when={props.detail?.(option)}>
                      {(detail) => <span class={styles.members}>{detail()}</span>}
                    </Show>
                  </>
                )}
              </Show>
            </button>
          </li>
        )}
      </For>
    </ul>
  )
}
