import { createSignal } from "solid-js"
import type { SessionView } from "./types"

// The session state the *transport* needs, held outside the
// component tree because `request()` is not a component and must not have to be
// handed a token by every caller.
//
// The CSRF token is deliberately kept in memory only — never in
// `localStorage`, never in a cookie the SPA can read. It is minted server-side
// inside the session record (`services/admin-auth/csrf.ts`) and handed to the
// SPA in the login and session bodies; a reload re-reads it from
// `GET /api/admin/auth/session`, which is a cookie-authenticated call. Nothing
// here is a credential the SPA could leak by outliving the tab.
//
// `username` is whose console this tab is. Tabs share one cookie, so another
// operator signing in elsewhere puts their session behind this tab's open views.
// `takenOverBy` names them from then on: no change is sent while it is set, and
// `AppLayout` closes the console over it.
//
// `sessionLost` is the last: a 401 from *any* endpoint means the cookie is gone
// or expired, and every surface must route to login rather than render a page
// full of error cards. One signal, one effect in `AppLayout`.

const [csrfToken, setCsrfToken] = createSignal<string | null>(null)
const [username, setUsername] = createSignal<string | null>(null)
const [takenOverBy, setTakenOverBy] = createSignal<string | null>(null)
const [sessionLost, setSessionLost] = createSignal(false)

export { csrfToken, sessionLost, takenOverBy }

/** A sign-in on this tab: whoever it is, the console is theirs. Clears any stale "lost" flag. */
export function startSession(session: SessionView): void {
  setCsrfToken(session.csrfToken)
  setUsername(session.username)
  setTakenOverBy(null)
  setSessionLost(false)
}

/**
 * The session behind the cookie, read again. Another operator's is not adopted: their token would
 * let this tab's views act under their name. The first operator signing in again lifts it.
 */
export function adoptSession(session: SessionView): void {
  const mine = username()
  if (mine === null || mine === session.username) {
    startSession(session)
    return
  }
  setCsrfToken(null)
  setTakenOverBy(session.username)
}

/** A deliberate logout: no redirect flag, because the caller navigates itself. */
export function clearSession(): void {
  setCsrfToken(null)
  setUsername(null)
  setTakenOverBy(null)
  setSessionLost(false)
}

/**
 * A 401 arrived. The token is worthless now, so it goes first — a mutation
 * racing this must not echo a token that belongs to a dead session.
 */
export function markSessionLost(): void {
  setCsrfToken(null)
  setSessionLost(true)
}
