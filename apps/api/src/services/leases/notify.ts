import type { VendAccountState } from "@multi-ai-router/core"
import type { PoolRepository } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { VEND_EVENT_NAMES, type VendEventHub } from "./events"

/**
 * Says a vend account changed state, to both audiences: apps (an SSE event on every pool the
 * account belongs to) and the operator (one `warn` line with stable fields an alert rule matches,
 * in the style of `scheduler/tasks/exhausted-retest.ts`). Never carries the key.
 */

export interface VendTransition {
  readonly accountId: string
  readonly label: string
  readonly state: VendAccountState
  readonly resetAt?: Date
  /** What moved it: `report`, `refill`, `retest`, `cooldown_expired`, `operator`. */
  readonly cause: string
}

export interface VendNotifier {
  announce(transition: VendTransition): Promise<void>
}

export interface VendNotifierDeps {
  readonly pools: Pick<PoolRepository, "listMembershipsForAccount" | "findByIds">
  readonly hub: VendEventHub
  readonly logger: Logger
  readonly now: () => Date
}

export function createVendNotifier(deps: VendNotifierDeps): VendNotifier {
  const log = deps.logger.child({ component: "key-vending" })
  return {
    announce: async (transition) => {
      const memberships = await deps.pools.listMembershipsForAccount(transition.accountId)
      const pools = await deps.pools.findByIds(memberships.map((row) => row.poolId))
      const at = deps.now().toISOString()
      const resetAt = transition.resetAt?.toISOString()
      log.warn("vend account state changed", {
        accountId: transition.accountId,
        label: transition.label,
        // Not `state`: the redactor scrubs that field name (an OAuth `state` is a credential).
        vendState: transition.state,
        cause: transition.cause,
        pools: pools.map((pool) => pool.name),
        ...(resetAt === undefined ? {} : { resetAt }),
      })
      if (transition.state === "disabled") return
      const event = VEND_EVENT_NAMES[transition.state]
      for (const pool of pools) {
        deps.hub.publish(pool.id, {
          event,
          data: {
            accountId: transition.accountId,
            label: transition.label,
            pool: pool.name,
            state: transition.state,
            ...(resetAt === undefined ? {} : { resetAt }),
            at,
          },
        })
      }
    },
  }
}
