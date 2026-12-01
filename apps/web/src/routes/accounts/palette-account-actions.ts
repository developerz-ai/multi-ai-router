import type { Accessor } from "solid-js"
import type { AccountView } from "../../lib/api/types"

export type PaletteAccountAction = "test" | "delete"

const ACTIONS: readonly PaletteAccountAction[] = ["test", "delete"]

export function stripParams(search: string): string {
  const params = new URLSearchParams(search)
  for (const action of ACTIONS) {
    if (params.has(action)) params.delete(action)
  }
  const result = params.toString()
  return result === "" ? "" : `?${result}`
}

/** Remove one-shot command params from the URL without a navigation or a replay. */
export function clearParams(): void {
  const search = stripParams(window.location.search)
  if (search === window.location.search) return
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + search + window.location.hash,
  )
}

export function clearParamsOnLeave(): void {
  if (window.location.pathname !== "/accounts") return
  const search = stripParams(window.location.search)
  if (search === window.location.search) return
  window.history.replaceState(window.history.state, "", window.location.pathname + search)
}

/**
 * Open the test panel through the same card control an operator uses: either the footer button or
 * the overflow menu's Test now item. The model is always typed by the operator.
 */
function pressTest(target: AccountView): void {
  requestAnimationFrame(() => {
    const card = window.document.querySelector<HTMLElement>(
      `[data-card-id="${CSS.escape(target.id)}"]`,
    )
    const footerButtons = card?.querySelectorAll<HTMLButtonElement>("footer button") ?? []
    const press = [...footerButtons].find((button) => button.textContent?.trim() === "Test now")
    if (press !== undefined) {
      press.click()
      return
    }
    // Where Test now lives in the overflow menu, the card's named trigger opens it; then
    // the menu's stable test id selects the Test now item.
    const menu = [...footerButtons].find(
      (button) => button.getAttribute("aria-haspopup") === "menu",
    )
    menu?.click()
    card?.querySelector<HTMLButtonElement>("[data-item-id='test']")?.click()
  })
}

export interface PaletteAccountHandlers {
  readonly accounts: Accessor<readonly AccountView[] | undefined>
  readonly clearStatus: () => void
  readonly clearProvider: () => void
  readonly status: Accessor<string>
  readonly provider: Accessor<string>
  readonly onDelete: (account: AccountView) => void
}

/**
 * Palette actions land as one-shot query params: `test=` reveals the card and opens its model box,
 * `delete=` opens the existing confirmation. Both wait for the list and replace the URL so a
 * reload or Back never repeats the command.
 */
export function readAccountCommands(handlers: PaletteAccountHandlers): void {
  const list = handlers.accounts()
  if (list === undefined) return
  const params = new URLSearchParams(window.location.search)
  const testId = params.get("test")
  const deleteId = params.get("delete")
  const target = list.find(
    (candidate) =>
      (testId !== null && candidate.id === testId) ||
      (deleteId !== null && candidate.id === deleteId),
  )
  if (target !== undefined) {
    if (testId === target.id) {
      if (handlers.status() !== "" && handlers.status() !== target.status) handlers.clearStatus()
      if (handlers.provider() !== "" && handlers.provider() !== target.provider) {
        handlers.clearProvider()
      }
      pressTest(target)
    }
    if (deleteId === target.id) handlers.onDelete(target)
  }
  clearParams()
}
