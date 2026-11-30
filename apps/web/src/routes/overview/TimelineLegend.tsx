import { Show } from "solid-js"
import styles from "./TimelineLegend.module.scss"

/** What each mark means, in words beside a sample of it. */
export function TimelineLegend(props: { readonly zoomed: boolean }) {
  return (
    <ul aria-label="Legend" class={styles.legend}>
      <li>
        <span aria-hidden="true" class={styles.swatchBar} /> Window, open to reset; fill is use (top
        5h, bottom 7d)
      </li>
      <li>
        <span aria-hidden="true" class={styles.swatchSpent} /> Spent: blocking now
      </li>
      <li>
        <span aria-hidden="true" class={styles.swatchFresh} /> Fresh: capacity coming back
      </li>
      <Show when={props.zoomed}>
        <li>
          <span aria-hidden="true" class={styles.swatchFocus} /> Next 12 hours, drawn wider
        </li>
      </Show>
      <li>Times are reported unless marked est.</li>
      <li>
        Exhausted: needs top-up, no reset is coming · Reauth: windows unknown until reconnected
      </li>
    </ul>
  )
}
