import type { Env } from "../config/env"
import type { Logger } from "../logging/logger"
import type { LeaseSweepPorts } from "../scheduler/tasks/lease-sweep"
import type { VendRefillPorts } from "../scheduler/tasks/vend-refill"
import type { CredentialCipher } from "../services/crypto/cipher"
import { createRotationCounters } from "../services/dataplane/rotation"
import type { FetchLike } from "../services/dataplane/types"
import {
  announceReady,
  createLeaseService,
  createVendCooling,
  createVendEventHub,
  createVendNotifier,
  type LeaseService,
  markReady,
  operatorEdited,
  operatorRecheck,
  probeVendBalance,
  type VendEventHub,
} from "../services/leases"
import type { createRuntimeRepositories } from "./runtime-repositories"

/**
 * Key vending's runtime (docs/plans/2026/12/06/101-key-vending/overview.md): the lease service, the
 * in-process cooldowns and SSE hub, and the two scheduler ports. Assembled apart from the inference
 * data plane on purpose — it shares the key verifier and the repositories, never the routing
 * catalog, health store or rotation counters.
 */
export interface VendPlane {
  readonly leases: LeaseService
  readonly events: VendEventHub
  readonly leaseSweep: LeaseSweepPorts
  readonly vendRefill: VendRefillPorts
  /** The operator's "Re-check now" on a vend account (`services/leases/recheck.ts`). */
  readonly operatorRecheck: (accountId: string) => Promise<boolean>
  /** An operator's edit that replaced the key or enabled the account (`operator-edits.ts`). */
  readonly operatorEdited: (accountId: string, edit: { readonly rekeyed: boolean }) => Promise<void>
  /** Cancels the cooldown timers. */
  stop(): void
}

export interface VendPlaneDeps {
  readonly env: Pick<Env, "vend" | "modelListingMaxBytes"> & {
    readonly failover: Pick<Env["failover"], "upstreamTimeoutMs">
  }
  readonly repositories: Pick<
    ReturnType<typeof createRuntimeRepositories>,
    "accounts" | "pools" | "balances" | "auditEvents" | "keyLeases" | "vendAccounts"
  >
  readonly cipher: Pick<CredentialCipher, "decrypt">
  readonly logger: Logger
  readonly now: () => Date
  /** The refill probe's one outbound GET. Injected so a test never reaches a real platform. */
  readonly fetch?: FetchLike
}

export function createVendPlane(deps: VendPlaneDeps): VendPlane {
  const { env, repositories, logger, now } = deps
  const log = logger.child({ component: "key-vending" })
  const { keyLeases: leases, vendAccounts } = repositories
  const events = createVendEventHub((error) =>
    log.error("vend event listener threw", { error: String(error) }),
  )
  const notifier = createVendNotifier({ pools: repositories.pools, hub: events, logger, now })
  const cooling = createVendCooling({
    now,
    // Runs only after `cooling` exists: a timer fires no sooner than the next tick.
    onExpired: (accountId) => {
      announceReady(transitions, accountId, "cooldown_expired").catch((error: unknown) =>
        log.error("vend cooldown end could not be announced", { accountId, error: String(error) }),
      )
    },
  })
  const transitions = { accounts: repositories.accounts, vendAccounts, cooling, notifier, now }

  const service = createLeaseService({
    leases,
    vendAccounts,
    pools: repositories.pools,
    accounts: repositories.accounts,
    balances: repositories.balances,
    cipher: deps.cipher,
    cooling,
    notifier,
    rotation: createRotationCounters(),
    audit: repositories.auditEvents,
    logger,
    now,
    config: env.vend,
  })

  const fetchImpl: FetchLike = deps.fetch ?? ((request, init) => fetch(request, init))
  return {
    leases: service,
    events,
    leaseSweep: { leases },
    vendRefill: {
      vendAccounts,
      lastReadAt: () => repositories.balances.lastFetchedAt(),
      probe: (row, signal) =>
        probeVendBalance(
          {
            cipher: deps.cipher,
            fetch: fetchImpl,
            balances: repositories.balances,
            timeoutMs: env.failover.upstreamTimeoutMs,
            maxResponseBytes: env.modelListingMaxBytes,
            now,
          },
          row,
          signal,
        ),
      markReady: (accountId, cause) => markReady(transitions, accountId, cause),
    },
    operatorRecheck: (accountId) => operatorRecheck(transitions, accountId),
    operatorEdited: (accountId, edit) => operatorEdited(transitions, accountId, edit),
    stop: () => cooling.stop(),
  }
}
