import styles from "./PoolFormDialog.module.scss"

interface TuningInputProps {
  readonly field: "weight" | "priority"
  readonly accountLabel: string
  readonly value: number
  readonly min: number
  /** Marked when the pool's current policy is the one that reads this number. */
  readonly highlighted: boolean
  readonly onInput: (raw: string) => void
}

/**
 * One membership number. Labelled per account rather than per column, because a screen reader
 * lands on "weight" forty times otherwise and none of them say whose.
 */
export function TuningInput(props: TuningInputProps) {
  return (
    <label class={styles.tune}>
      <span class={props.highlighted ? styles.tuneLabelActive : styles.tuneLabel}>
        {props.field}
      </span>
      <input
        aria-label={`${props.field} for ${props.accountLabel}`}
        class={styles.number}
        max={10_000}
        min={props.min}
        onInput={(event) => props.onInput(event.currentTarget.value)}
        required
        step={1}
        type="number"
        value={props.value}
      />
    </label>
  )
}
