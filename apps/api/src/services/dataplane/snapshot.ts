import {
  type AccountSnapshot,
  type LimiterReading,
  mergeQuotaWindows,
  type RoutingSnapshot,
} from "../routing"
import type { AccountHealthState, HealthStore } from "./health"
import { accountHealthFacts } from "./health-observation"
import type { RotationCounters } from "./rotation"
import type { RoutingCatalog } from "./types"

/**
 * The one snapshot a request's selection reads, assembled from the warm catalog and the warm
 * health store. No I/O, no query, no clock of its own — the clock is passed in.
 *
 * Split from the store itself because they change for different reasons: the store changes when a
 * new health *signal* arrives, this changes when the pure filter needs a new *field* to decide on.
 */

/**
 * The account's routing view with live health overlaid.
 *
 * The stored status is the operator's word (`disabled`, `needs_reauth` after a failed reauth); the
 * breaker's is the router's. The breaker wins whenever it has something to say, because it is the
 * fresher of the two — but it never promotes an account the operator disabled, and it never says
 * `disabled` itself: that word belongs to the operator, and a key the provider refused overlays as
 * a `cooling_down` carrying `cooldownReason: "credential-rejected"` (`routing/breaker.ts`).
 *
 * Quota windows follow the same shape and for the same reason. The catalog hydrates what was
 * persisted, which is what a just-booted replica knows; this process's own readings usually say
 * more. `mergeQuotaWindows` settles it per kind by `lastCheckedAt` — what neither names survives,
 * and durable retirement defeats same/older local facts through revision and tombstone metadata.
 */
export function overlayHealth(
  account: AccountSnapshot,
  state: AccountHealthState,
): AccountSnapshot {
  const configuredBlocks =
    account.status === "disabled" ||
    account.status === "needs_reauth" ||
    account.status === "exhausted"
  const status =
    configuredBlocks || state.breaker.status === "active" ? account.status : state.breaker.status
  const quotaWindows = mergeQuotaWindows(account.quotaWindows ?? [], state.quotaWindows)
  const limiterWindows = state.limiterWindows.map(toLimiterReading)

  return {
    ...account,
    status,
    // Absent stays absent: routing reads an absent set as *unknown*, and an empty array is the
    // different, wrong claim that we looked and this account holds no windows.
    ...(quotaWindows.length === 0 ? {} : { quotaWindows }),
    ...(limiterWindows.length === 0 ? {} : { limiterWindows }),
    health: {
      cooldownUntil: state.breaker.cooldownUntil,
      cooldownSource: state.breaker.cooldownSource,
      ...(state.breaker.cooldownReason === undefined
        ? {}
        : { cooldownReason: state.breaker.cooldownReason }),
      consecutiveFailures: state.breaker.consecutiveFailures,
      inFlight: state.inFlight,
      recentTokens: state.recentTokens,
      // Carried, never folded into `cooldownUntil`: the hold is the router's own gate and the
      // cooldown is what the provider said. Merging them would show an operator a countdown to a
      // reset nobody reported.
      ...(state.probeHeldUntil === null ? {} : { probeHeldUntil: state.probeHeldUntil }),
    },
    ...(state.refusedModels === undefined ? {} : { refusedModels: state.refusedModels }),
    ...(state.hungModels === undefined ? {} : { hungModels: state.hungModels }),
  }
}

/**
 * The overlay, memoized on the identity of its two inputs. Catalog rows and health states are
 * replaced, never mutated (`health.ts` `write`), so an account nothing touched since the last
 * request reuses its view: a steady fleet allocates nothing per request (plan 101, 02.8 / 03.3).
 */
const overlays = new WeakMap<
  AccountSnapshot,
  { readonly state: AccountHealthState; readonly view: AccountSnapshot }
>()

function overlayMemo(account: AccountSnapshot, state: AccountHealthState): AccountSnapshot {
  const hit = overlays.get(account)
  if (hit !== undefined && hit.state === state) return hit.view
  const view = overlayHealth(account, state)
  overlays.set(account, { state, view })
  return view
}

/**
 * A limiter reading as selection reads it: the name, the number, and how the number was come by.
 * Reset survives so ranking ignores expired facts. Limit and remaining are not consumed here.
 */
function toLimiterReading(window: {
  readonly limiter: string
  readonly resetsAt?: Date
  readonly utilization?: number
  readonly utilizationSource: LimiterReading["utilizationSource"]
}): LimiterReading {
  return {
    limiter: window.limiter,
    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
    utilizationSource: window.utilizationSource,
    ...(window.utilization === undefined ? {} : { utilization: window.utilization }),
  }
}

/**
 * The one snapshot a request's selection reads. Built from warm memory; no I/O, no query.
 *
 * `rotation` stamps each pool with the counter its rotation policy reads this request
 * (`rotation.ts`). Absent, the pools carry whatever the catalog holds — nothing today — and every
 * rotation policy sees `0`, which a caller that is not the dispatcher (a probe, a test of the pure
 * chain) is entitled to.
 */
export function buildSnapshot(
  catalog: RoutingCatalog,
  health: Pick<HealthStore, "stateOf"> & Partial<Pick<HealthStore, "reconcile">>,
  now: Date,
  rotation?: Pick<RotationCounters, "current">,
): RoutingSnapshot {
  const accounts = catalog.accounts()
  for (const account of accounts) {
    health.reconcile?.(account.id, accountHealthFacts(account))
  }
  const pools = catalog.pools()
  return {
    accounts: accounts.map((account) => overlayMemo(account.snapshot, health.stateOf(account.id))),
    pools:
      rotation === undefined
        ? pools
        : pools.map((pool) => ({ ...pool, rotationCounter: rotation.current(pool.id) })),
    now,
  }
}
