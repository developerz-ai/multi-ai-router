import type { Logger } from "./logging/logger"
import type {
  AccountModelsService,
  AccountsService,
  ConnectService,
  DiscoverModelsService,
  EgressProxyService,
  RecheckService,
  TestNowService,
} from "./services/accounts"
import type { AdminAuthService } from "./services/admin-auth"
import type { DeviceGrantService } from "./services/device-grant"
import type { AccountAuthProbe } from "./services/health/claudeAuthProbe"
import type { KeysService } from "./services/keys"
import type { LeaseService } from "./services/leases"
import type { PoolReaper, PoolsService } from "./services/pools"
import type { SettingsService } from "./services/settings"
import type { UsageService } from "./services/usage-read"
import type { ReportDeliveryService, UsageReportService } from "./services/usage-report"

/**
 * The Hono environment every route and middleware in the transport layer shares. Transport is
 * the only layer that knows Hono exists (docs/idea/01-architecture.md, dependency rule 5), so
 * this type never leaves it.
 */
export interface AppEnv {
  Variables: {
    /** Safe trace label echoed at ingress; caller-supplied labels may repeat. */
    requestId: string
    /** Server-owned attempt join key, independent of the caller's trace label. */
    correlationId: string
    /** Safe caller-supplied label, including caller UUIDs; null when absent. */
    clientRequestId: string | null
    /** Request-scoped logger, pre-bound with `requestId` and `component`. */
    log: Logger
  }
}

/**
 * Everything the admin plane is mounted against.
 *
 * The CRUD services arrive already wrapped in the cache-coherence decorators
 * from `services/admin/coherence.ts`, so a mutation reaching this bundle has
 * already taken effect on the request path. `recheck` is the one remaining reach
 * *into* the data plane, and it is the complete list: the console can clear an
 * account's breaker marks, and it can do nothing else to a live request.
 */
export interface AdminServices {
  readonly auth: AdminAuthService
  readonly accounts: AccountsService
  readonly egressProxies: EgressProxyService
  readonly pools: PoolsService
  /** The `pool_reap` task's deletion: an empty pool, and the keys it leaves reaching nothing. */
  readonly poolReaper: PoolReaper
  readonly keys: KeysService
  /** Clients waiting for an operator to approve them a key (`/connect`), and what they are told. */
  readonly deviceGrants: DeviceGrantService
  readonly usage: UsageService
  /**
   * The weekly usage reports (issue #227): the list/get/preview endpoints, and `generate`, which
   * the scheduler's report task calls so one builder serves both.
   */
  readonly usageReports: UsageReportService
  /**
   * Discord delivery of the weekly report (issue #229): the re-send route and the scheduler task's
   * due-posting half share this one instance, so both claim through the same path.
   */
  readonly usageReportDelivery: ReportDeliveryService
  /**
   * One field for three route groups: configuration, scheduled-task health and the audit feed are
   * one screen and one service — see `services/settings/service.ts`.
   */
  readonly settings: SettingsService
  /** Key vending's console reads: a pool's recent leases and vend status (no credential). */
  readonly leases?: Pick<LeaseService, "poolStatus" | "recentLeases">
  /** The "Re-check now" button's server side, per account and for all of them. */
  readonly recheck: RecheckService
  /**
   * The "Test now" button's server side: one real, opt-in completion against one account, distinct
   * from `recheck` because it actually spends a request (`services/accounts/test-now.ts`).
   */
  readonly testNow: TestNowService
  /**
   * "Is this Claude subscription still logged in", asked of the CLI's own credential file — free,
   * contacts no provider, and owns the `needs_reauth` transition
   * (`services/health/claudeAuthProbe.ts`).
   *
   * Exposed because the keepalive sweep must ask it *before* spending a turn: a credential that is
   * already dead fails the test for a reason only a human can fix, so billing one to re-learn that
   * is a slow leak. Absent when no `claude` CLI is available to answer.
   */
  readonly authProbe?: AccountAuthProbe
  /**
   * "Discover models": reads the upstream's own listing and merges it into `supportedModels` —
   * adds, never removes — through the one list writer (`services/accounts/discover-models.ts`).
   */
  readonly discoverModels: DiscoverModelsService
  /** `PATCH` / `PUT /:id/models`: add and remove single ids, or a replace that names its removals. */
  readonly models: AccountModelsService
  /** Connect and reconnect, both flows: the `claude` CLI's login, and the router's own PKCE one. */
  readonly connect: ConnectService
}
