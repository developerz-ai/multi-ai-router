import { TextField } from "../../components/Field"
import styles from "./KeyFormDialog.module.scss"

/**
 * The rate-limit half of the key form. It lives here rather than in
 * `KeyFormDialog` so the dialog stays inside the repo's 300-line ceiling;
 * it is a pair of plain inputs and makes no routing or credential decision.
 */
export interface KeyFormCeilingProps {
  readonly requests: string
  readonly windowSeconds: string
  readonly onRequestsChange: (value: string) => void
  readonly onWindowSecondsChange: (value: string) => void
}

export function KeyFormCeiling(props: KeyFormCeilingProps) {
  return (
    <div class={styles.pair}>
      <TextField
        hint="Optional ceiling for this key."
        inputmode="numeric"
        label="Requests"
        min="1"
        onInput={(event) => props.onRequestsChange(event.currentTarget.value)}
        type="number"
        value={props.requests}
      />
      <TextField
        hint="Window in seconds. Both halves or neither — empty both to remove the ceiling; one alone is refused."
        inputmode="numeric"
        label="Per (seconds)"
        min="1"
        onInput={(event) => props.onWindowSecondsChange(event.currentTarget.value)}
        type="number"
        value={props.windowSeconds}
      />
    </div>
  )
}
