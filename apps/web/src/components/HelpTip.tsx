import { createSignal, createUniqueId, type JSX, Show } from "solid-js"
import styles from "./HelpTip.module.scss"

export interface HelpTipProps {
  /** The trigger's accessible name and the popover's, e.g. "About accounts". Sentence case. */
  readonly label: string
  readonly children: JSX.Element
}

/**
 * A short explanation beside a heading. Hover and focus open it, Escape and leaving the
 * component close it, and the trigger's `aria-describedby` points at the visible text while it is
 * open. Nothing inside is focusable by design, so no focus trap is needed: Tab moves straight past
 * the trigger and the popover disappears when focus leaves.
 */
export function HelpTip(props: HelpTipProps) {
  const [open, setOpen] = createSignal(false)
  const id = createUniqueId()
  const close = () => setOpen(false)

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !open()) return
    event.preventDefault()
    event.stopPropagation()
    close()
  }

  return (
    <span class={styles.root}>
      <button
        aria-describedby={open() ? id : undefined}
        aria-expanded={open() ? "true" : "false"}
        class={styles.trigger}
        onClick={() => setOpen(!open())}
        onFocus={() => setOpen(true)}
        onBlur={close}
        onKeyDown={onKeyDown}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={close}
        type="button"
      >
        {props.label}
      </button>
      <Show when={open()}>
        <span class={styles.popover} id={id} role="tooltip">
          {props.children}
        </span>
      </Show>
    </span>
  )
}
