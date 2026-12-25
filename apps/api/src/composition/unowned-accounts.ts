import type { Logger } from "../logging/logger"

/**
 * The Claude accounts this process cannot use because it does not own them: a number for `/metrics`
 * on every scrape, and one `error` line when it outlasts what a hand-over takes.
 *
 * The process stays ready meanwhile. It is the only one with an open listener by then, it serves
 * every other account, and withdrawing it would turn the loss of some accounts into the loss of all.
 * So this is where a release that never got its accounts shows, and it has to be loud.
 */
export interface UnownedAccounts {
  count(): number
  /** Asked after every attempt to own them. */
  check(): void
}

export function createUnownedAccounts(deps: {
  /** The accounts that need an owner: those with a config directory. */
  readonly ids: () => readonly string[]
  readonly owned: (accountId: string) => boolean
  readonly withinMs: number
  readonly clock?: () => number
  readonly logger: Pick<Logger, "info" | "error">
}): UnownedAccounts {
  const clock = deps.clock ?? (() => performance.now())
  let since: number | undefined
  let said = false
  const away = () => deps.ids().filter((id) => !deps.owned(id))
  return {
    count: () => away().length,
    check() {
      const accountIds = away()
      if (accountIds.length === 0) {
        if (said) deps.logger.info("claude accounts owned again", { component: "runtime" })
        since = undefined
        said = false
        return
      }
      since ??= clock()
      const forMs = Math.round(clock() - since)
      if (said || forMs < deps.withinMs) return
      said = true
      deps.logger.error("claude accounts not owned by this process; requests for them fail", {
        component: "runtime",
        accountIds,
        forMs,
      })
    },
  }
}
