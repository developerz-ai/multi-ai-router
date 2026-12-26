import type { Database, PoolSample, SqlConnection } from "@multi-ai-router/db"
import type { Env } from "../config/env"
import type { Logger } from "../logging/logger"
import type { RouterMetrics } from "../observability"
import type { SdkQuotaStore } from "../providers"
import type { ExclusiveStorageAttachment } from "../providers/claude-sdk/replica-storage"
import type { Scheduler } from "../scheduler"
import type { RoutingCatalogStore } from "../services/catalog"
import type { PriceBook } from "../services/cost"
import type {
  AccountStatusWriter,
  CeilingKey,
  Dispatcher,
  HealthStore,
  QuotaWindowWriter,
  RouterKeyVerifier,
} from "../services/dataplane"
import type { ModelCatalogStore } from "../services/models"
import type { BillingRule } from "../services/routing"
import type { KeyDayReader } from "../services/usage-read"
import type { AdminServices } from "../types"
import type { VendPlane } from "./vend"

export interface RuntimeDeps {
  readonly env: Env
  readonly database: Database
  /** Main SQL handle retained for pool diagnostics; scheduler locks use a separate pool. */
  readonly sql: SqlConnection
  /** The same pool's own occupancy sample, for `router_db_pool_connections` — `main.ts`. */
  readonly dbPoolStats: () => PoolSample
  /** This pool's backends in `pg_stat_activity`, read off the scrape path (12.18). */
  readonly dbOpenConnections?: () => Promise<number>
  readonly logger: Logger
  /** Optional override. Production constructs the configured attachment helper or local guardian. */
  readonly storageAttachment?: ExclusiveStorageAttachment
}

export interface Runtime {
  readonly admin: AdminServices
  readonly verifier: RouterKeyVerifier
  readonly dispatcher: Dispatcher
  readonly catalog: RoutingCatalogStore
  readonly health: HealthStore
  /**
   * The two halves of quota state, exposed for the same reason {@link health} is: they are warm,
   * per-runtime, and invalidated from outside the request that wrote them. One holds what the Agent
   * SDK reported for each Account, the other makes an observed reading durable off the request path.
   */
  readonly sdkQuota: SdkQuotaStore
  readonly quotaWriter: QuotaWindowWriter
  /**
   * The durable half of {@link health}: the standing blocks the breaker forms, written through to
   * `accounts.status` so `exhausted` outlives the process that observed it.
   */
  readonly statusWriter: AccountStatusWriter
  /**
   * The warm model catalog and the warm price book, both exposed for `GET /v1/catalog` — the one
   * listing that answers with a size and a price beside each model. Warm for the reason everything
   * else here is: the endpoint that enumerates the router is the one an operator polls.
   */
  readonly models: ModelCatalogStore
  readonly prices: PriceBook
  /** What no account may be billed for on a router key, for the listings. */
  readonly billingRule: (key: CeilingKey) => BillingRule | undefined
  /** What one router key used today, for `GET /v1/providers`. Off every request path. */
  readonly keyUsage: KeyDayReader
  /** Exposed for the admin plane's "run now" and for shutdown ordering; the timers are internal. */
  readonly scheduler: Scheduler
  /** Key vending: the lease service and its pool event hub, mounted on the data plane by `main.ts`. */
  readonly vend: Pick<VendPlane, "leases" | "events">
  /** What `GET /metrics` renders. Fed from the usage drain, the scheduler, and per-scrape gauges. */
  readonly metrics: RouterMetrics
  /**
   * Startup ownership state for the readiness probe: `pending` withholds `/readyz` until this
   * replica owns all config-dir accounts, `none` is a fresh install, `acquired` is latched, and
   * `waiting` (ready) says the process this one replaces still holds them.
   */
  ownershipReadiness(): Promise<"none" | "pending" | "waiting" | "acquired">
  /** Loads the catalog and starts the background writers. Awaited before the listener opens. */
  start(): Promise<void>
  /** Ends the pool event streams, which have no end of their own, before the HTTP drain. */
  endEventStreams(): void
  /**
   * Gives the config-dir accounts to the successor while responses still stream. For a process whose
   * listener is closed; never rejects.
   */
  handOver(): Promise<void>
  /** Close data-plane admission, after the HTTP drain. */
  closeAdmission(): void
  /** Flushes what is queued and stops the timers. */
  stop(): Promise<void>
}
