import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js"
import { parseDeepLink, withoutDeepLink } from "../../lib/account-deep-link"
import type { AccountView } from "../../lib/api/types"

export type ProvidersState = "pending" | "ready" | "failed"

export interface DeepLinkHandlers {
  /** The loaded fleet, or undefined while the list is still on its way. */
  readonly accounts: Accessor<readonly AccountView[] | undefined>
  /** Whether the providers read has data. Reconnect waits on it: the connect flow decides the press. */
  readonly providers: Accessor<ProvidersState>
  /** Makes the target's card visible — clears any filter that hides it — before the press. */
  readonly onReveal: (account: AccountView) => void
  readonly onReconnect: (account: AccountView) => void
  readonly onEdit: (account: AccountView) => void
}

export interface DeepLinkState {
  /** The linked account is gone. */
  readonly missing: Accessor<boolean>
  /** A reconnect link is held because the providers read failed; a retry resumes it. */
  readonly providersFailed: Accessor<boolean>
  readonly dismiss: () => void
}

/**
 * Runs the press an Overview link asked for (`?reconnect=`, `?edit=`), or for `?recheck=` only
 * reveals the card and focuses its Re-check: a link is untrusted input, and an admin mutation
 * waits for the operator's own click. Runs once the accounts list (and, for reconnect, the
 * providers list) has loaded, then takes the param out of the URL with a history *replace*, so a
 * refresh or Back never repeats it. Read from `window.location` at mount: the links come from
 * another route, so arriving here always mounts this page.
 */
export function useAccountDeepLink(handlers: DeepLinkHandlers): DeepLinkState {
  const [missing, setMissing] = createSignal(false)
  const [providersFailed, setProvidersFailed] = createSignal(false)
  let pending = parseDeepLink(window.location.search)
  let observer: MutationObserver | undefined
  onCleanup(() => observer?.disconnect())

  createEffect(
    () => ({ accounts: handlers.accounts(), providers: handlers.providers() }),
    ({ accounts, providers }) => {
      const link = pending
      if (link === null || accounts === undefined) return
      const account = accounts.find((candidate) => candidate.id === link.accountId)
      // Existence first: a link to a deleted account is gone whatever the providers read says.
      // Otherwise a reconnect is not consumed while providers are unknown — treating an unknown
      // connect flow as an API key would open Edit for a subscription and throw the link away.
      if (account !== undefined && link.action === "reconnect" && providers !== "ready") {
        setProvidersFailed(providers === "failed")
        return
      }
      setProvidersFailed(false)
      pending = null
      const { pathname, search, hash } = window.location
      window.history.replaceState(
        window.history.state,
        "",
        pathname + withoutDeepLink(search) + hash,
      )

      if (account === undefined) {
        setMissing(true)
        return
      }
      handlers.onReveal(account)
      switch (link.action) {
        case "reconnect":
          return handlers.onReconnect(account)
        case "edit":
          return handlers.onEdit(account)
        case "recheck":
          // The phone view may need to unfold a second nested list before the card exists.
          observer = new MutationObserver(() => {
            if (revealCard(account.id)) observer?.disconnect()
          })
          observer.observe(document.body, { childList: true, subtree: true })
          if (revealCard(account.id)) observer.disconnect()
      }
    },
  )

  return { missing, providersFailed, dismiss: () => setMissing(false) }
}

/**
 * Scrolls the card into view, marks it as the one the link named, and focuses its Re-check press
 * (or, where Re-check lives in the overflow, the menu that holds it). The press stays the operator's.
 */
function revealCard(id: string): boolean {
  const card = document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"]`)
  if (card === null) return false
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  card.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" })
  card.setAttribute("data-linked", "true")
  card.addEventListener("focusout", function clear(event) {
    if (event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return
    card.removeAttribute("data-linked")
    card.removeEventListener("focusout", clear)
  })
  const buttons = [...card.querySelectorAll<HTMLButtonElement>("footer button")]
  const target =
    buttons.find((button) => button.textContent?.trim() === "Re-check") ??
    card.querySelector<HTMLButtonElement>("button[aria-haspopup=menu]")
  target?.focus({ preventScroll: true })
  return true
}
