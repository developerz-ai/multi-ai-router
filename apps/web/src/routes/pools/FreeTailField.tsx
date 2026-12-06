import { createUniqueId, Show } from "solid-js"
import styles from "./PoolFormDialog.module.scss"

/**
 * The `cost-tier` pool's opt-in for its free members to serve a named model, as the last tier.
 * Off by default: a client ordering its own fallbacks by cost must not be handed a free model ahead
 * of a paid one it has not tried. A request for the `free` model reaches them either way.
 */
export function FreeTailField(props: {
  readonly shown: boolean
  readonly value: boolean
  readonly onChange: (value: boolean) => void
}) {
  const hint = createUniqueId()
  return (
    <Show when={props.shown}>
      <div>
        <label class={styles.memberLabel}>
          <input
            aria-describedby={hint}
            checked={props.value}
            class={styles.checkbox}
            onChange={(event) => props.onChange(event.currentTarget.checked)}
            type="checkbox"
          />
          Free tail — free members serve named models, last
        </label>
        <p class={styles.hint} id={hint}>
          Off: free-billed members serve only requests for the "free" model. Leave it off for a
          client that walks its own paid fallbacks before asking for free.
        </p>
      </div>
    </Show>
  )
}
