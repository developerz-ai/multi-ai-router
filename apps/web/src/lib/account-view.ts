// The Accounts page's view: Cards (the default) or List, one row per account for a laptop screen.
// Remembered per browser the way the theme is (`theme-dom.ts`): a store that is empty, stale or
// unreadable is Cards, never an error.

export const ACCOUNT_VIEWS = [
  { value: "cards", label: "Cards" },
  { value: "list", label: "List" },
] as const

export type AccountViewMode = (typeof ACCOUNT_VIEWS)[number]["value"]

export const ACCOUNT_VIEW_STORAGE_KEY = "mar.accounts.view"

/** Anything unrecognised — absent, stale, hand-edited — is Cards. */
export function parseAccountView(raw: string | null): AccountViewMode {
  return ACCOUNT_VIEWS.find((view) => view.value === raw)?.value ?? "cards"
}

export function loadAccountView(): AccountViewMode {
  try {
    return parseAccountView(localStorage.getItem(ACCOUNT_VIEW_STORAGE_KEY))
  } catch {
    // Private mode, blocked storage — a missing preference is not an error.
    return "cards"
  }
}

export function storeAccountView(view: AccountViewMode): void {
  try {
    localStorage.setItem(ACCOUNT_VIEW_STORAGE_KEY, view)
  } catch {
    // The choice holds for this visit and simply does not survive the reload.
  }
}
