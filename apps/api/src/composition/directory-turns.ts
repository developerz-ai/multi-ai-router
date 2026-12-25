/**
 * The Claude turns that still need their Account's config directory, counted so a leaving process
 * can hand each directory over the moment the last of its turns is done with it — not when the
 * answer ends. A direct HTTP turn is done once its request is on the wire: what remains is a
 * response body, and no credential file, refresh or subprocess stands behind it. An Agent-SDK turn
 * is done when its body is, because the CLI that writes it may refresh the login until then.
 */
export interface DirectoryTurns {
  /** One turn needs the directory; the returned function says it no longer does. Idempotent. */
  enter(accountId: string): () => void
  /** Whether a turn needs the directory now. */
  open(accountId: string): boolean
  /** Resolves once none does. Turns that enter meanwhile are waited for too. */
  settled(accountId: string): Promise<void>
}

interface Turns {
  open: number
  readonly none: PromiseWithResolvers<void>
}

export function createDirectoryTurns(): DirectoryTurns {
  const accounts = new Map<string, Turns>()
  return {
    enter(accountId) {
      const turns = accounts.get(accountId) ?? { open: 0, none: Promise.withResolvers<void>() }
      accounts.set(accountId, turns)
      turns.open += 1
      let left = false
      return () => {
        if (left) return
        left = true
        turns.open -= 1
        if (turns.open > 0) return
        accounts.delete(accountId)
        turns.none.resolve()
      }
    },
    open: (accountId) => accounts.has(accountId),
    settled: (accountId) => accounts.get(accountId)?.none.promise ?? Promise.resolve(),
  }
}
