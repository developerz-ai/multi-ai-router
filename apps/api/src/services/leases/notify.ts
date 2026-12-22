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
  readonly label: string
  readonly state: VendAccountState
  readonly resetAt?: Date
  /** What moved it: `report`, `refill`, `retest`, `cooldown_expired`, `operator`. */
  readonly cause: string
}

/** Synchronous: said in the same instant it was decided, so the last event is the last verdict. */
export type Announce = (transition: VendTransition) => void

export interface VendNotifier {
  /**
   * Looks up whom to tell. Asked **before** the account's state is read or moved: a lookup between
   * the decision and the event would let a later verdict's event go out first.
   */
  audience(accountId: string): Promise<Announce>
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
    audience: async (accountId) => {
      const memberships = await deps.pools.listMembershipsForAccount(accountId)
      const pools = await deps.pools.findByIds(memberships.map((row) => row.poolId))
      return ({ label, state, resetAt: until, cause }) => {
        const at = deps.now().toISOString()
        const resetAt = until?.toISOString()
        log.warn("vend account state changed", {
          accountId,
          label,
          // Not `state`: the redactor scrubs that field name (an OAuth `state` is a credential).
          vendState: state,
          cause,
          pools: pools.map((pool) => pool.name),
          ...(resetAt === undefined ? {} : { resetAt }),
        })
        if (state === "disabled") return
        const event = VEND_EVENT_NAMES[state]
        for (const pool of pools) {
          deps.hub.publish(pool.id, {
            event,
            data: {
              accountId,
              label,
              pool: pool.name,
              state,
              ...(resetAt === undefined ? {} : { resetAt }),
              at,
            },
          })
        }
      }
    },
  }
}
