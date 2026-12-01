// The account detail pane lives at `/accounts?account=<id>`: one route, one list, and a URL a
// person can copy. Pure helpers, so every transition (open, close, Back) is testable without a DOM.
//
// The existing action links (`?reconnect=`, `?edit=`, `?recheck=`) are one-shot admin presses and
// are removed from the URL once consumed. `account` is different: it is view state that must
// survive a refresh, so it is kept until the pane is dismissed.

export const ACCOUNT_PARAM = "account"

/** The id named by a detail link, or null when there is none. Empty values are not links. */
export function detailIdFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get(ACCOUNT_PARAM)
  return id === null || id === "" ? null : id
}

/** The same list URL with the pane opened, preserving unrelated decoded parameter values. */
export function withDetail(search: string, id: string): string {
  const params = new URLSearchParams(search)
  params.set(ACCOUNT_PARAM, id)
  return `?${params.toString()}`
}

/** The same list URL with the pane closed. Does not touch action params or filters. */
export function withoutDetail(search: string): string {
  const params = new URLSearchParams(search)
  params.delete(ACCOUNT_PARAM)
  const rest = params.toString()
  return rest === "" ? "" : `?${rest}`
}
