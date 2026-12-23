import { createEffect } from "solid-js"

// Focus containment for every overlay: the mobile navigation drawer, `Modal`, and
// the account detail sheet. Small and specific: this is not a dialog library, and
// it grows an option only when a second overlay needs one.

/** Traps open right now, the newest last. Only the newest answers the keyboard. */
const openTraps: symbol[] = []

/** Whether an overlay holds the keyboard, so a page's own shortcuts stand down. */
export function isFocusTrapped(): boolean {
  return openTraps.length > 0
}

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",")

function focusable(container: HTMLElement): HTMLElement[] {
  // `getClientRects()` rather than `offsetParent`: the drawer is
  // `position: fixed`, and `offsetParent` is unreliable inside a fixed subtree.
  // This asks the only question that matters — is the element laid out?
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.getClientRects().length > 0,
  )
}

export interface FocusTrapOptions {
  /** The element to contain focus within. */
  readonly container: () => HTMLElement | undefined
  /** Trap only while this is true — false on desktop, where nav is not modal. */
  readonly active: () => boolean
  readonly onEscape: () => void
  /** Where focus goes on close. Defaults to whatever had it when the trap opened. */
  readonly restoreTo?: () => HTMLElement | undefined
}

/**
 * Traps Tab within `container` while `active()`, closes on `Escape`, and puts
 * focus back where it came from on the way out. A trap opened over another (a
 * confirm over a dialog) silences the one beneath until it closes, so one Escape
 * closes one overlay.
 *
 * Cleanup is the whole point: Solid disposes the previous run before the next,
 * so the listener and the focus restore fire exactly once when `active()` flips
 * to false — and again if the component unmounts while open.
 */
export function createFocusTrap(options: FocusTrapOptions): void {
  createEffect(
    () => (options.active() ? options.container() : undefined),
    (container) => {
      if (container === undefined) return

      const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const items = focusable(container)
      // A form is opened to be filled in: start on its first control, not on the header's Close.
      const field = items.find((item) => item.matches("form :is(input, select, textarea)"))
      ;(field ?? items[0])?.focus()

      const trap = Symbol("focus-trap")
      openTraps.push(trap)

      const onKeyDown = (event: KeyboardEvent) => {
        if (openTraps.at(-1) !== trap) return
        if (event.key === "Escape") {
          event.preventDefault()
          options.onEscape()
          return
        }
        if (event.key !== "Tab") return

        const items = focusable(container)
        const first = items[0]
        const last = items[items.length - 1]
        if (first === undefined || last === undefined) return

        const active = document.activeElement
        const outside = !container.contains(active)

        if (event.shiftKey && (active === first || outside)) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (active === last || outside)) {
          event.preventDefault()
          first.focus()
        }
      }

      document.addEventListener("keydown", onKeyDown)

      return () => {
        document.removeEventListener("keydown", onKeyDown)
        openTraps.splice(openTraps.indexOf(trap), 1)
        // Already placed: by the caller, or by the overlay that opened as this one closed.
        const active = document.activeElement
        if (active !== null && active !== document.body && !container.contains(active)) return
        const restore = options.restoreTo?.() ?? previous
        // A confirmed delete removes the row whose button opened the dialog before the dialog
        // closes; focusing that detached node drops focus to `<body>`. The page's main landmark
        // is the nearest place that still exists.
        if (restore?.isConnected === true && restore !== document.body) restore.focus()
        else document.querySelector<HTMLElement>("main")?.focus()
      }
    },
  )
}
