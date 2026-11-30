// Overview's attention rows link straight to the press an account needs:
// `/accounts?reconnect=<id>`, `?recheck=<id>`, `?edit=<id>`. Pure: a query string in, the one
// action it asks for out — and the query string with every action removed, so a refresh never
// repeats the press.

export type DeepLinkAction = "reconnect" | "recheck" | "edit"

export interface AccountDeepLink {
  readonly action: DeepLinkAction
  readonly accountId: string
}

/** In this order: one link is one press, and reconnect is the one a person is waiting on. */
const ACTIONS: readonly DeepLinkAction[] = ["reconnect", "recheck", "edit"]

export function parseDeepLink(search: string): AccountDeepLink | null {
  const params = new URLSearchParams(search)
  for (const action of ACTIONS) {
    const accountId = params.get(action)
    if (accountId !== null && accountId !== "") return { action, accountId }
  }
  return null
}

export function withoutDeepLink(search: string): string {
  const params = new URLSearchParams(search)
  for (const action of ACTIONS) params.delete(action)
  const rest = params.toString()
  return rest === "" ? "" : `?${rest}`
}
