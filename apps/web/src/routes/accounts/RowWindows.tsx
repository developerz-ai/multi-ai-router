import { createMemo, Show } from "solid-js"
import type { HeroKind } from "../../lib/account-card"
import { rowWindows } from "../../lib/account-row"
import { windowsNote } from "../../lib/account-windows-note"
import type { AccountView } from "../../lib/api/types"
import { quotaWindowTone } from "../../lib/quota-windows"
import { Index } from "../../lib/solid-compat"
import styles from "./RowWindows.module.scss"

export interface RowWindowsProps {
  readonly account: AccountView
  readonly heroKind: HeroKind
}

/**
 * A list row's quota windows: the 5h and 7d ones as two small bars with their percent, from the
 * same readings the card's lanes draw; the card's own words ("metered", "windows unknown") when
 * there are none worth drawing. Resets and the other windows are in the detail pane.
 */
export function RowWindows(props: RowWindowsProps) {
  const note = createMemo(() => windowsNote(props.account, props.heroKind))
  const windows = createMemo(() => rowWindows(props.account.availability?.quotaWindows ?? []))

  return (
    <div class={styles.root} data-row-windows>
      <Show
        fallback={
          <ul aria-label={`Quota windows for ${props.account.label}`} class={styles.list}>
            <Index each={windows().shown}>
              {(window) => (
                <li
                  class={styles.window}
                  data-row-window
                  data-tone={quotaWindowTone(window())}
                  title={`${window().title}: ${window().utilizationText} used${
                    window().spent ? ", spent — holding the account out of routing" : ""
                  }`}
                >
                  <span class={styles.label}>{window().label}</span>
                  <span aria-hidden="true" class={styles.track}>
                    <span
                      class={styles.fill}
                      style={{ width: `${Math.min(1, window().utilization ?? 0) * 100}%` }}
                    />
                  </span>
                  <span class={styles.used}>{window().utilizationText}</span>
                </li>
              )}
            </Index>
          </ul>
        }
        when={note()}
      >
        {(flat) => (
          <span class={styles.note} title={flat().long}>
            {flat().short}
          </span>
        )}
      </Show>
      <Show when={note() === null && windows().more > 0}>
        <span class={styles.more} title="The other quota windows are in the account's details.">
          +{windows().more}
        </span>
      </Show>
    </div>
  )
}
