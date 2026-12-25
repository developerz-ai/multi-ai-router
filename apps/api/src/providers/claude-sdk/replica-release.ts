import { describeError } from "@multi-ai-router/core"
import type { AccountReplicaLeaseRepository } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import type { ReplicaLeaseEntry } from "./replica-lease-types"

/**
 * Gives accounts back, each once `ended` resolves for it, and answers with the ones it kept.
 *
 * One at a time, because their ends have nothing to do with each other: an Account whose work did
 * not end cleanly may still have a writer in its directory, so its lease stays and is renewed, and
 * every other Account goes to the next process without waiting for it.
 */
export async function releaseAccounts(
  entries: readonly ReplicaLeaseEntry[],
  ended: (accountId: string) => Promise<void>,
  deps: {
    readonly repository: Pick<AccountReplicaLeaseRepository, "drain" | "release">
    readonly valid: (entry: ReplicaLeaseEntry) => boolean
    readonly logger?: Pick<Logger, "warn" | "error">
  },
): Promise<string[]> {
  const kept: string[] = []
  const release = async (entry: ReplicaLeaseEntry) => {
    const { accountId } = entry.handle
    if (!deps.valid(entry)) return
    try {
      await ended(accountId)
    } catch (error) {
      kept.push(accountId)
      deps.logger?.error("claude account kept: its work here did not end cleanly", {
        component: "runtime",
        accountId,
        error: describeError(error, 200),
      })
      return
    }
    entry.draining = true
    try {
      if (deps.valid(entry) && (await deps.repository.drain(entry.handle)))
        await deps.repository.release(entry.handle)
    } catch (error) {
      // Nothing works there any more, so nothing renews it either: the row lapses by itself.
      deps.logger?.warn("account lease not released; it lapses", {
        component: "runtime",
        accountId,
        error: describeError(error, 200),
      })
    }
    entry.abort.abort()
  }
  await Promise.all(entries.map(release))
  return kept
}
