import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  flush,
  onCleanup,
  Show,
  untrack,
} from "solid-js"
import styles from "./Menu.module.scss"

export interface MenuItem {
  /** Stable within one menu; also what a test or a caller keys on. */
  readonly id: string
  readonly label: string
  /** `danger` for the destructive door — Delete…, Disable…. Colour plus the word, never colour alone. */
  readonly tone?: "danger"
  /** Shown but not pressable, and skipped by the arrow keys. */
  readonly disabled?: boolean
  readonly onSelect?: () => void
}

export interface MenuProps {
  /** The trigger's accessible name and the menu's: "More actions for claude-max-1". */
  readonly label: string
  readonly items: readonly MenuItem[]
}

/**
 * The overflow menu on a card: the actions an operator reaches for now and then, one press away
 * instead of a row of buttons. The ARIA menu-button pattern, whole: the trigger carries
 * `aria-haspopup` / `aria-expanded`, the items rove focus (arrows wrap, Home / End jump), Escape
 * hands focus back to the trigger, and a press outside or a selection closes it.
 *
 * Selecting closes the menu and returns focus to the trigger *before* the item runs, so a dialog
 * the item opens takes focus from the trigger and gives it back there when it closes.
 */
export function Menu(props: MenuProps) {
  const menuId = createUniqueId()
  const [open, setOpen] = createSignal(false)
  // By id, never by object or index: a poll hands the menu fresh item objects, and a prepended
  // item shifts every index — either would orphan the focused button.
  const [active, setActive] = createSignal<string | null>(null)
  let root: HTMLDivElement | undefined
  let trigger: HTMLButtonElement | undefined

  const ids = createMemo(() => props.items.map((item) => item.id), undefined)
  const itemFor = (id: string) => props.items.find((item) => item.id === id)
  const enabled = (): readonly string[] =>
    props.items.filter((item) => item.disabled !== true).map((item) => item.id)

  /** Resolved from the DOM as it is now, so focus lands on the button that is mounted. */
  const focusItem = (id: string | undefined) => {
    if (id === undefined) return
    setActive(id)
    const buttons = root?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? []
    for (const button of buttons) if (button.dataset.itemId === id) button.focus()
  }

  const openAt = (edge: "first" | "last") => {
    const list = enabled()
    const id = edge === "first" ? list[0] : list[list.length - 1]
    flush(() => setOpen(true))
    focusItem(id)
  }

  const close = (returnFocus: boolean) => {
    setOpen(false)
    setActive(null)
    if (returnFocus) trigger?.focus()
  }

  const step = (delta: 1 | -1) => {
    const list = enabled()
    if (list.length === 0) return
    const at = list.indexOf(active() ?? "")
    focusItem(list[at === -1 ? 0 : (at + delta + list.length) % list.length])
  }

  const onMenuKey = (event: KeyboardEvent) => {
    const list = enabled()
    switch (event.key) {
      case "ArrowDown":
        step(1)
        break
      case "ArrowUp":
        step(-1)
        break
      case "Home":
        focusItem(list[0])
        break
      case "End":
        focusItem(list[list.length - 1])
        break
      case "Escape":
        close(true)
        break
      case "Tab":
        // Focus moves on with the Tab itself; the menu just gets out of the way.
        close(false)
        return
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  const onTriggerKey = (event: KeyboardEvent) => {
    // With nothing pressable, focus stays on the trigger — Escape has to work from there too.
    if (event.key === "Escape" && open()) {
      event.preventDefault()
      close(true)
      return
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()
    openAt(event.key === "ArrowDown" ? "first" : "last")
  }

  const select = (id: string) => {
    const item = itemFor(id)
    if (item === undefined || item.disabled === true) return
    close(true)
    item.onSelect?.()
  }

  // A poll that removes (or disables) the focused item would drop focus to <body>. Hand it to the
  // nearest survivor in the old order — the next one down, else the one above — and close onto the
  // trigger when nothing pressable is left. `enabled()` is read tracked on purpose: a poll can
  // disable the focused item in place, ids unchanged, and that must move focus too.
  let previous: readonly string[] = []
  createEffect(
    () => ({ order: ids(), live: enabled() }),
    ({ order, live }) => {
      const current = untrack(active)
      const before = previous
      previous = order
      if (!untrack(open) || current === null || live.includes(current)) return
      if (live.length === 0) return close(true)
      const at = before.indexOf(current)
      const after = before.slice(at + 1).find((id) => live.includes(id))
      const above = [...before.slice(0, Math.max(at, 0))].reverse().find((id) => live.includes(id))
      focusItem(after ?? above ?? live[0])
    },
  )

  const onOutside = (event: Event) => {
    if (open() && root !== undefined && !root.contains(event.target as Node | null)) close(false)
  }
  document.addEventListener("pointerdown", onOutside)
  onCleanup(() => document.removeEventListener("pointerdown", onOutside))

  // Focus landing outside the trigger and the menu (Tab off the trigger of an all-disabled menu, a
  // programmatic focus elsewhere) dismisses it. Focus landing nowhere does not: a press on an item
  // blurs the focused one first, and closing then would unmount the item before its click.
  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget
    if (open() && next instanceof Node && root?.contains(next) === false) close(false)
  }

  return (
    <div class={styles.root} onFocusOut={onFocusOut} ref={root}>
      <button
        aria-controls={open() ? menuId : undefined}
        aria-expanded={open() ? "true" : "false"}
        aria-haspopup="menu"
        aria-label={props.label}
        class={styles.trigger}
        onClick={() => (open() ? close(false) : openAt("first"))}
        onKeyDown={onTriggerKey}
        ref={trigger}
        type="button"
      >
        <svg aria-hidden="true" class={styles.dots} viewBox="0 0 16 16">
          <circle cx="3.5" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.5" cy="8" r="1.25" />
        </svg>
      </button>

      <Show when={open()}>
        <div
          aria-label={props.label}
          class={styles.menu}
          id={menuId}
          onKeyDown={onMenuKey}
          role="menu"
        >
          <For each={ids()}>
            {(id) => (
              <button
                aria-disabled={itemFor(id)?.disabled === true ? "true" : undefined}
                class={styles.item}
                data-item-id={id}
                data-tone={itemFor(id)?.tone}
                onClick={() => select(id)}
                role="menuitem"
                tabindex={active() === id ? 0 : -1}
                type="button"
              >
                {itemFor(id)?.label}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
