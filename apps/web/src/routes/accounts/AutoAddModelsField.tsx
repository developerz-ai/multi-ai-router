import { createUniqueId, Show } from "solid-js"
import styles from "./AccountEditDialog.module.scss"

/**
 * The per-account switch for the hourly catalog sweep's add-only extension of "Models it serves".
 * Shown only where it can act: an HTTP account (a Claude subscription's catalog is the SDK's).
 */
export function AutoAddModelsField(props: {
  readonly shown: boolean
  readonly value: boolean
  readonly onChange: (value: boolean) => void
}) {
  const hint = createUniqueId()
  return (
    <Show when={props.shown}>
      <div class={styles.toggle}>
        <label class={styles.toggleLabel}>
          <input
            aria-describedby={hint}
            checked={props.value}
            class={styles.checkbox}
            onChange={(event) => props.onChange(event.currentTarget.checked)}
            type="checkbox"
          />
          Add new models the provider lists
        </label>
        <p class={styles.toggleHint} id={hint}>
          Hourly, add-only: ids the provider newly lists join a non-empty list. On OpenRouter only
          newer versions of the models on the list do. Nothing is removed, an id you removed does
          not come back, and an empty list (any model) is left alone.
        </p>
      </div>
    </Show>
  )
}
