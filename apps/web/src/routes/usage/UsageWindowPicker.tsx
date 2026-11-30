import { For } from "solid-js"
import {
  isCustomRange,
  USAGE_WINDOWS,
  type UsageRange,
  usageWindowLabel,
} from "../../lib/api/usage"
import styles from "./UsageWindowPicker.module.scss"

export interface UsageWindowPickerProps {
  readonly range: UsageRange
  readonly onSelect: (range: UsageRange) => void
}

/**
 * Today / 7 days / 30 days / Lifetime. A custom range presses none of them; it is set under
 * "More". A real `<fieldset>` so the `<legend>` names the group for assistive tech without an
 * `aria-label` that can drift from the visible wording.
 */
export function UsageWindowPicker(props: UsageWindowPickerProps) {
  return (
    <fieldset class={styles.windows}>
      <legend class={styles.groupLabel}>Window</legend>
      <For each={USAGE_WINDOWS}>
        {(value) => (
          <button
            aria-pressed={!isCustomRange(props.range) && props.range === value ? "true" : "false"}
            class={styles.window}
            onClick={() => props.onSelect(value)}
            type="button"
          >
            {usageWindowLabel(value)}
          </button>
        )}
      </For>
    </fieldset>
  )
}
