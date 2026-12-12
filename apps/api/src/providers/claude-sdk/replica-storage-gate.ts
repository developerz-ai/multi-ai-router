import { describeError } from "@multi-ai-router/core"
import type { Logger } from "../../logging/logger"
import type { ReplicaAttachment } from "./replica-lease-types"

/**
 * Whether this process holds the account storage, asked before any lease row is touched. Storage it
 * cannot hold makes a lease useless, and taking one (or asking for it) would cost the replica that
 * does hold the storage its accounts.
 */
export function createStorageGate(
  storage: ReplicaAttachment,
  logger?: Pick<Logger, "warn">,
): () => Promise<boolean> {
  let refused = false
  return async () => {
    try {
      await storage.prepare?.()
      refused = false
      return true
    } catch (error) {
      // Every account on every beat meets the same refusal: one line until it clears.
      if (!refused)
        logger?.warn("account storage unavailable to this process; leaving its leases alone", {
          error: describeError(error, 200),
        })
      refused = true
      return false
    }
  }
}
