import { createSignal, createUniqueId, type JSX, onCleanup, onMount } from "solid-js"
import { Icon } from "./Icon"
import styles from "./InfoTip.module.scss"

export interface InfoTipProps {
  /** The button's accessible name, e.g. "About Overview". */
  readonly label: string
  /** The explanation. Short: a sentence or two the operator reads on purpose. */
  readonly children: JSX.Element
}

/**
 * A `?` beside a heading that holds the explanation the screen used to print
 * inline. The screen stays quiet; the words are one hover or one Tab away.
 *
 * The text is always in the DOM and always the button's description, so a
 * screen reader hears it on focus whether or not the bubble is showing. The
 * bubble opens on hover and on focus, and Escape closes it without moving
 * focus (WCAG 1.4.13: dismissable, hoverable, persistent).
 */
export function InfoTip(props: InfoTipProps) {
  const id = createUniqueId()
  const [open, setOpen] = createSignal(false)

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && open()) {
      event.stopPropagation()
      setOpen(false)
    }
  }
  // Escape must work while the pointer, not focus, is what opened it.
  document.addEventListener("keydown", onKeyDown)
  onCleanup(() => document.removeEventListener("keydown", onKeyDown))

  // Hover is a pointer convenience on the wrapper (button and bubble together,
  // so the pointer can move onto the text); the button is what keyboards reach.
  let root: HTMLSpanElement | undefined
  onMount(() => {
    const show = () => setOpen(true)
    const hide = () => setOpen(false)
    root?.addEventListener("mouseenter", show)
    root?.addEventListener("mouseleave", hide)
    onCleanup(() => {
      root?.removeEventListener("mouseenter", show)
      root?.removeEventListener("mouseleave", hide)
    })
  })

  return (
    <span class={styles.root} ref={root}>
      <button
        aria-describedby={id}
        aria-label={props.label}
        class={styles.button}
        onBlur={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        type="button"
      >
        <Icon name="help" />
      </button>
      <span class={styles.bubble} data-open={open() ? "true" : "false"} id={id} role="tooltip">
        {props.children}
      </span>
    </span>
  )
}
