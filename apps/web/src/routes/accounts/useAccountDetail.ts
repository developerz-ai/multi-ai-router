import { createEffect, createMemo, createSignal } from "solid-js"
import { isFocusTrapped } from "../../lib/focus-trap"
import type { AccountView } from "../../lib/queries/accounts"
import type { Accessor } from "../../lib/solid-compat"
import { detailIdFromSearch, withDetail, withoutDetail } from "./account-detail-url"

// Detail-pane view state for the Accounts route: the `?account=<id>` URL, its opener map for
// focus restoration, and the list's Enter/J/K grammar. Kept out of the route so neither file
// crosses the repo's 300-line ceiling; the list itself stays mounted while the pane is open.

export interface AccountDetailState {
  readonly detailId: Accessor<string | null>
  readonly missingId: Accessor<string | null>
  readonly selected: Accessor<AccountView | undefined>
  /** Push a history entry and remember the element focus returns to on close. */
  readonly openDetail: (account: AccountView, opener?: HTMLElement | null) => void
  /** Replace the URL so Back cannot reopen a dismissed pane, then restore focus. */
  readonly closeDetail: () => void
  readonly dispose: () => void
}

export function useAccountDetail(
  accounts: Accessor<readonly AccountView[] | undefined>,
): AccountDetailState {
  const [detailId, setDetailId] = createSignal<string | null>(
    detailIdFromSearch(window.location.search),
  )
  const openers = new Map<string, HTMLElement>()
  const [missingId, setMissingId] = createSignal<string | null>(null)
  const selected = createMemo(() => accounts()?.find((account) => account.id === detailId()))

  const restoreFocusAfter = (id: string | null) => {
    const opener = id === null ? undefined : openers.get(id)
    if (opener?.isConnected === true) opener.focus({ preventScroll: true })
  }
  const openDetail = (account: AccountView, opener?: HTMLElement | null) => {
    setMissingId(null)
    if (opener instanceof HTMLElement) openers.set(account.id, opener)
    history.pushState(null, "", withDetail(window.location.search, account.id))
    setDetailId(account.id)
  }
  const closeDetail = () => {
    const id = detailId()
    history.replaceState(null, "", withoutDetail(window.location.search))
    setDetailId(null)
    restoreFocusAfter(id)
  }
  const syncFromUrl = () => {
    const previous = detailId()
    const next = detailIdFromSearch(window.location.search)
    if (next === null && previous !== null) restoreFocusAfter(previous)
    setDetailId(next)
  }
  createEffect(
    () => ({ id: detailId(), rows: accounts() }),
    ({ id, rows }) => {
      if (id !== null && rows !== undefined && !rows.some((row) => row.id === id)) {
        setMissingId(id)
        closeDetail()
      }
    },
  )
  const onListKeyDown = (event: KeyboardEvent) => {
    if (detailId() !== null || isFocusTrapped() || event.defaultPrevented) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (!["Enter", "j", "J", "k", "K"].includes(event.key)) return
    const target = event.target
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    )
      return
    const cards = [...document.querySelectorAll<HTMLElement>("[data-card-id]")]
    if (cards.length === 0) return
    const active = document.activeElement
    const current = active instanceof HTMLElement ? cards.indexOf(active) : 0
    if (event.key === "Enter" && current >= 0) {
      const id = cards[current]?.dataset.cardId
      const account = id === undefined ? undefined : accounts()?.find((row) => row.id === id)
      if (account !== undefined) {
        event.preventDefault()
        openDetail(account, cards[current])
      }
      return
    }
    if (event.key === "j" || event.key === "k" || event.key === "J" || event.key === "K") {
      event.preventDefault()
      const step = event.key.toLowerCase() === "j" ? 1 : -1
      const next = Math.min(cards.length - 1, Math.max(0, current + step))
      cards[next]?.focus({ preventScroll: false })
    }
  }

  window.addEventListener("popstate", syncFromUrl)
  document.addEventListener("keydown", onListKeyDown)
  return {
    detailId,
    missingId,
    selected,
    openDetail,
    closeDetail,
    dispose: () => {
      window.removeEventListener("popstate", syncFromUrl)
      document.removeEventListener("keydown", onListKeyDown)
    },
  }
}
