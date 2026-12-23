import { createSignal, Show } from "solid-js"
import type { JSX } from "../../lib/solid-compat"
import styles from "./UsageFold.module.scss"

export interface UsageFoldProps {
  /** The control's words: what opening it shows. */
  readonly summary: string
  /** A quiet qualifier after the summary — a count, a state. */
  readonly hint?: string
  /** Open on arrival. Read once: after that the operator owns the toggle. */
  readonly initiallyOpen?: boolean
  /**
   * Mount the content on first open, then keep it mounted. For a panel that polls (the live
   * feed), so a folded section costs nothing until someone looks at it.
   */
  readonly lazy?: boolean
  /**
   * The folds left open on this page, by summary. A fold rebuilt with each window's figures reads
   * it on arrival, so a new window does not shut what the operator opened.
   */
  readonly kept?: Set<string> | undefined
  readonly children: JSX.Element
}

/**
 * One fold on the Usage page: a native `<details>`, so it is keyboard-operable and announced as
 * expanded/collapsed without any ARIA of its own.
 */
export function UsageFold(props: UsageFoldProps) {
  // Read once, at mount: after that the operator owns the toggle, and a prop change must not
  // snap the fold shut under them.
  const initiallyOpen = props.initiallyOpen === true || props.kept?.has(props.summary) === true
  const [opened, setOpened] = createSignal(initiallyOpen)

  return (
    <details
      class={styles.fold}
      onToggle={(event) => {
        if (event.currentTarget.open) {
          setOpened(true)
          props.kept?.add(props.summary)
        } else props.kept?.delete(props.summary)
      }}
      open={initiallyOpen}
    >
      <summary class={styles.summary}>
        {/* One flex item, so a long summary and its hint wrap as one sentence. */}
        <span>
          {props.summary}
          <Show when={props.hint}>{(hint) => <span class={styles.hint}> · {hint()}</span>}</Show>
        </span>
      </summary>
      <div class={styles.body}>
        <Show fallback={props.children} when={props.lazy === true}>
          <Show when={opened()}>{props.children}</Show>
        </Show>
      </div>
    </details>
  )
}
