import { describeError } from "@multi-ai-router/core"
import type { Logger } from "../../logging/logger"
import type { ReplicaAttachment } from "./replica-lease-types"
import { LocalStorageHeldElsewhere } from "./replica-storage"

export interface StorageGate {
  /** Whether this process holds the account storage now. Never throws. */
  held(): Promise<boolean>
  /** The last answer was no, because another live process on this node holds it. */
  heldElsewhere(): boolean
}

/**
 * Whether this process holds the account storage, asked before any lease row is touched. Storage it
 * cannot hold makes a lease useless, and taking one (or asking for it) would cost the replica that
 * does hold the storage its accounts.
 */
export function createStorageGate(
  storage: ReplicaAttachment,
  logger?: Pick<Logger, "warn">,
): StorageGate {
  let refused = false
  let elsewhere = false
  return {
    async held() {
      try {
        await storage.prepare?.()
        refused = false
        elsewhere = false
        return true
      } catch (error) {
        elsewhere = error instanceof LocalStorageHeldElsewhere
        // Every account on every beat meets the same refusal: one line until it clears.
        if (!refused)
          logger?.warn("account storage unavailable to this process; leaving its leases alone", {
            error: describeError(error, 200),
          })
        refused = true
        return false
      }
    },
    heldElsewhere: () => elsewhere,
  }
}
