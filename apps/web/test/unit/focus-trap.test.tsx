import { expect, test } from "bun:test"
import { createSignal, flush } from "solid-js"
import { render } from "solid-js/web"
import { Modal } from "../../src/components/Modal"
import { createFocusTrap, isFocusTrapped } from "../../src/lib/focus-trap"
import { DomEvent } from "../support/solid-plugin"

/**
 * A confirmed delete removes the row whose button opened the dialog before the dialog closes.
 * Restoring focus to that detached button dropped keyboard focus to `<body>`; the trap now falls
 * back to the page's main landmark.
 */
test("focus goes to <main> when the node that opened the dialog is gone", () => {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const main = document.createElement("main")
  main.tabIndex = -1
  const opener = document.createElement("button")
  main.appendChild(opener)
  host.appendChild(main)
  opener.focus()

  const [open, setOpen] = createSignal(false)
  const dispose = render(() => {
    let panel: HTMLDivElement | undefined
    createFocusTrap({ container: () => panel, active: open, onEscape: () => setOpen(false) })
    return (
      <div ref={panel}>
        <button type="button">inside</button>
      </div>
    )
  }, host)
  try {
    setOpen(true)
    // Solid 2 applies a write on a microtask, so two writes in one tick collapse into a single
    // effect run that only ever sees the last one. This case is about the trap opening and then
    // closing, which are two ticks: flush between them or the trap never installs.
    flush()
    opener.remove()
    setOpen(false)
    flush()
    expect(document.activeElement === main).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})

test("focus returns to the opener when it is still on the page", () => {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const opener = document.createElement("button")
  host.appendChild(opener)
  opener.focus()

  const [open, setOpen] = createSignal(false)
  const dispose = render(() => {
    let panel: HTMLDivElement | undefined
    createFocusTrap({ container: () => panel, active: open, onEscape: () => setOpen(false) })
    return (
      <div ref={panel}>
        <button type="button">inside</button>
      </div>
    )
  }, host)
  try {
    setOpen(true)
    flush()
    expect(document.activeElement?.textContent).toBe("inside")
    setOpen(false)
    flush()
    expect(document.activeElement === opener).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})

test("a dialog holding a form opens on its first field, not on Close", () => {
  const dispose = render(
    () => (
      <Modal onClose={() => {}} open title="Form">
        <form>
          <input aria-label="name" />
        </form>
      </Modal>
    ),
    document.body,
  )
  try {
    flush()
    expect(document.activeElement?.getAttribute("aria-label")).toBe("name")
  } finally {
    dispose()
  }
})

/** Two traps in one tree, the second opened over the first, with a record of what each was told. */
function stacked(run: (press: (key: string) => Event, closed: string[], inner: Element) => void) {
  const host = document.createElement("div")
  document.body.appendChild(host)
  const closed: string[] = []
  const [confirming, setConfirming] = createSignal(false)
  const dispose = render(
    () => (
      <>
        <Modal onClose={() => closed.push("outer")} open title="Outer">
          <button type="button">outer action</button>
        </Modal>
        <Modal
          onClose={() => {
            closed.push("inner")
            setConfirming(false)
          }}
          open={confirming()}
          title="Inner"
        >
          <button type="button">middle</button>
          <button type="button">last</button>
        </Modal>
      </>
    ),
    host,
  )
  try {
    flush()
    setConfirming(true)
    flush()
    const press = (key: string) => {
      const event = new DomEvent("keydown", { bubbles: true, cancelable: true })
      Object.defineProperty(event, "key", { value: key })
      document.activeElement?.dispatchEvent(event)
      flush()
      return event
    }
    const inner = [...document.querySelectorAll('[role="dialog"]')].at(-1)
    if (inner === undefined) throw new Error("the inner dialog never opened")
    run(press, closed, inner)
  } finally {
    dispose()
    host.remove()
  }
}

test("Escape closes only the dialog on top, and the one beneath answers the next press", () => {
  stacked((press, closed) => {
    press("Escape")
    expect(closed).toEqual(["inner"])
    press("Escape")
    expect(closed).toEqual(["inner", "outer"])
  })
})

test("Tab stays with the dialog on top: the one beneath does not pull focus back", () => {
  stacked((press, _closed, inner) => {
    const middle = [...inner.querySelectorAll("button")].find((b) => b.textContent === "middle")
    middle?.focus()
    expect(press("Tab").defaultPrevented).toBe(false)
    expect(document.activeElement === middle).toBe(true)
  })
})

test("the page can ask whether a dialog holds the keyboard", () => {
  expect(isFocusTrapped()).toBe(false)
  stacked(() => expect(isFocusTrapped()).toBe(true))
  expect(isFocusTrapped()).toBe(false)
})
