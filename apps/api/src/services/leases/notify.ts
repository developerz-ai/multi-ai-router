import type { VendAccountState } from "@multi-ai-router/core"
import type { AccountRow, PoolRepository } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { VEND_EVENT_NAMES, type VendEventHub } from "./events"

/**
 * Says a vend account changed state, to both audiences: apps (an SSE event on every pool the
 * account belongs to) and the operator (one `warn` line with stable fields an alert rule matches,
 * in the style of `scheduler/tasks/exhausted-retest.ts`). Never carries the key.
 */

export interface VendStateNow {
  readonly state: VendAccountState
  readonly resetAt?: Date
}

export interface VendNotifier {
  /**
   * `cause`: what moved it, `report`, `refill`, `retest`, `cooldown_expired` or `operator`. Never
   * rejects: the move is made by then, and must not be undone or left half done over its event.
   */
  announce(
    account: Pick<AccountRow, "id" | "label">,
    now: VendStateNow,
    cause: string,
  ): Promise<void>
}

export interface VendNotifierDeps {
  readonly pools: Pick<PoolRepository, "listMembershipsForAccount" | "findByIds">
  readonly hub: VendEventHub
  readonly logger: Logger
  readonly now: () => Date
}

export function createVendNotifier(deps: VendNotifierDeps): VendNotifier {
  const log = deps.logger.child({ component: "key-vending" })
  const poolsOf = async (accountId: string) => {
    const memberships = await deps.pools.listMembershipsForAccount(accountId)
    return deps.pools.findByIds(memberships.map((row) => row.poolId))
  }
  return {
    announce: async ({ id: accountId, label }, { state, resetAt: until }, cause) => {
      const pools = await poolsOf(accountId).catch((error: unknown) => {
        // The account has moved: whoever moved it finishes, and the operator still gets the alert.
        log.error("vend account state change could not be sent to its pools", {
          accountId,
          error: String(error),
        })
        return []
      })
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
    },
  }
}
