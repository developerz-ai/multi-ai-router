import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { createFocusTrap } from "../lib/focus-trap"
import {
  emptySuggestions,
  PALETTE_PAGES,
  type PaletteCommand,
  type PaletteInput,
  paletteCommands,
  rankCommands,
} from "../lib/palette"
import styles from "./CommandPalette.module.scss"

export interface CommandPaletteProps extends PaletteInput {
  readonly open: boolean
  readonly onClose: () => void
  readonly onNavigate: (href: string) => void
  readonly onRecheckAll: () => void
  /** Modified Enter: the shell decides how a new tab is opened. */
  readonly onOpenNewTab?: (href: string) => void
  /** Destructive commands hand the subject back to the route's own confirmation. */
  readonly onConfirmDestructive?: (command: PaletteCommand) => void
  /** Where focus returns when the palette closes; defaults to whatever opened it. */
  readonly restoreFocusTo?: () => HTMLElement | undefined
}

/**
 * The palette never owns a credential or a mutation. Navigation commands call
 * the shell's router hook; action commands call the same authorized flows the
 * screens use (Re-check all from the shell, deep links for reconnect, reveal,
 * copy, mint and test). Destructive commands hand back to a confirmation.
 */
export function CommandPalette(props: CommandPaletteProps) {
  const [query, setQuery] = createSignal("")
  const [selected, setSelected] = createSignal(0)
  let panel: HTMLDivElement | undefined
  let field: HTMLInputElement | undefined

  const results = createMemo(() => {
    const input: PaletteInput = {
      pages: props.pages ?? PALETTE_PAGES,
      accounts: props.accounts ?? [],
      pools: props.pools ?? [],
      keys: props.keys ?? [],
      attention: props.attention ?? [],
    }
    const search = query().trim()
    return search === "" ? emptySuggestions(input) : rankCommands(paletteCommands(input), search)
  })

  createEffect(() => {
    if (selected() >= results().length) setSelected(0)
  })

  createFocusTrap({
    container: () => panel,
    active: () => props.open,
    restoreTo: () => props.restoreFocusTo?.(),
    onEscape: () => props.onClose(),
  })

  const activate = (command: PaletteCommand, newTab = false) => {
    if (command.destructive === true) {
      // Never execute a destructive action here: ask the route to open its own
      // confirmation, and only then close the palette.
      props.onConfirmDestructive?.(command)
      props.onClose()
      return
    }
    if (command.kind === "recheckAll") props.onRecheckAll()
    else if (command.href !== undefined) {
      if (newTab) props.onOpenNewTab?.(command.href)
      else props.onNavigate(command.href)
    }
    props.onClose()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const count = results().length

    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (count > 0) setSelected((index) => (index + 1) % count)
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      if (count > 0) setSelected((index) => (index - 1 + count) % count)
    } else if (event.key === "Enter") {
      event.preventDefault()
      const command = results()[selected()]
      if (command !== undefined) activate(command, event.ctrlKey || event.metaKey || event.shiftKey)
    }
  }

  return (
    <Show when={props.open}>
      <div class={styles.layer}>
        <div
          aria-hidden="true"
          class={styles.scrim}
          data-testid="palette-scrim"
          onClick={() => props.onClose()}
        />
        <div
          aria-label="Command palette"
          aria-modal="true"
          class={styles.panel}
          ref={panel}
          role="dialog"
        >
          <div class={styles.search}>
            <input
              aria-label="Search commands"
              autocomplete="off"
              class={styles.field}
              onInput={(event) => {
                setQuery(event.currentTarget.value)
                setSelected(0)
              }}
              onkeydown={onKeyDown}
              placeholder="Search pages, accounts, pools, keys"
              type="search"
              ref={field}
            />
            <span aria-hidden="true" class={styles.hint}>
              Esc
            </span>
          </div>

          <div class={styles.list} role="listbox">
            <For each={results()}>
              {(command, index) => (
                <button
                  aria-selected={selected() === index() ? "true" : "false"}
                  data-selected={selected() === index() ? "true" : "false"}
                  class={styles.option}
                  onClick={() => {
                    setSelected(index())
                    activate(command)
                  }}
                  role="option"
                  tabIndex={-1}
                  type="button"
                >
                  <span class={styles.title}>{command.title}</span>
                  <span class={styles.detail}>{command.detail}</span>
                </button>
              )}
            </For>
            <Show when={results().length === 0}>
              <div class={styles.empty}>No commands match that search.</div>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  )
}
