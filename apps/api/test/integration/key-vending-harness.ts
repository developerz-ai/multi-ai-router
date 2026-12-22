import { generateRouterKey, routerKeyDisplayPrefix } from "@multi-ai-router/core"
import {
  createAccountBalanceRepository,
  createAccountRepository,
  createApiKeyRepository,
  createAuditRepository,
  createKeyLeaseRepository,
  createPoolRepository,
  createVendAccountRepository,
  type DatabaseHandle,
} from "@multi-ai-router/db"
import { Hono, type MiddlewareHandler } from "hono"
import { createVendPlane, type VendPlane } from "../../src/composition/vend"
import { createLogger } from "../../src/logging/logger"
import type { AdminAuthEnv } from "../../src/middleware/adminAuth"
import { errorHandler, notFoundHandler } from "../../src/middleware/errorHandler"
import { requestLogger } from "../../src/middleware/logger"
import { requestId } from "../../src/middleware/requestId"
import { adminPoolRoutes } from "../../src/routes/admin/pools"
import { leaseRoutes } from "../../src/routes/v1/leases"
import { createRouterKeyVerifier } from "../../src/services/dataplane"
import { repositoryCandidateLoader } from "../../src/services/dataplane/auth/scope"
import type {
  IssueLeaseBody,
  LeaseGrant,
  LeaseView,
  PoolVendStatus,
} from "../../src/services/leases"
import type { PoolsService } from "../../src/services/pools"
import type { AppEnv } from "../../src/types"
import { cipher } from "../unit/dataplane/fixtures"

/**
 * Key vending, booted for real against a per-suite Postgres: the production verifier and
 * repositories, the production vend plane (`composition/vend.ts`), real Hono with the request
 * logger and error handler — and a **mocked** platform behind `fetch`, so no test reaches Kubeez.
 */

export const KUBEEZ = {
  service: "kubeez",
  authHeader: "X-API-Key",
  authScheme: "raw",
  balance: { path: "/v1/balance", field: "credits" },
} as const

/** Deliberately outside every redaction pattern: a leak would show up verbatim in a log line. */
export const plainKey = (): string => `KZPLAIN${crypto.randomUUID().replaceAll("-", "")}`

export interface PlatformCall {
  readonly url: string
  readonly headers: Headers
}

export interface VendHarnessOptions {
  readonly now?: () => Date
  readonly keepaliveSeconds?: number
  /** Serve another plane's leases and events: the production runtime's, whose wiring is under test. */
  readonly plane?: Pick<VendPlane, "leases" | "events">
}

export function vendHarness(handle: () => DatabaseHandle, options: VendHarnessOptions = {}) {
  const db = handle().db
  const crypt = cipher()
  const logLines: string[] = []
  const logger = createLogger({ level: "debug", write: (line) => logLines.push(line) })
  const now = options.now ?? (() => new Date())
  const accounts = createAccountRepository(db)
  const pools = createPoolRepository(db)
  const keys = createApiKeyRepository(db)
  const balances = createAccountBalanceRepository(db)
  const auditEvents = createAuditRepository(db)
  const leaseRepository = createKeyLeaseRepository(db)
  const vendAccounts = createVendAccountRepository(db)
  const platform = { balance: 0, status: 200, calls: [] as PlatformCall[] }

  const vend = createVendPlane({
    env: {
      vend: {
        leaseDefaultTtlSeconds: 900,
        leaseMaxTtlSeconds: 3_600,
        rateLimitCooldownSeconds: 60,
        refillIntervalMinutes: 15,
        refillBatchSize: 25,
        refillMinBalance: 0,
        leaseRetentionDays: 30,
        eventsKeepaliveSeconds: 20,
        leaseSweepIntervalMinutes: 5,
      },
      failover: { upstreamTimeoutMs: 5_000 },
      modelListingMaxBytes: 1_048_576,
    },
    repositories: {
      accounts,
      pools,
      balances,
      auditEvents,
      keyLeases: leaseRepository,
      vendAccounts,
    },
    cipher: crypt,
    logger,
    now,
    fetch: async (request) => {
      platform.calls.push({ url: request.url, headers: request.headers })
      return Response.json({ credits: platform.balance }, { status: platform.status })
    },
  })

  const served = options.plane ?? vend

  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader(keys),
    cipher: crypt,
  })
  const pass: MiddlewareHandler<AdminAuthEnv> = async (_c, next) => next()
  const app = new Hono<AppEnv>()
  app.use("*", requestId())
  app.use("*", requestLogger(logger))
  app.onError(errorHandler(logger))
  app.notFound(notFoundHandler())
  app.route(
    "/",
    leaseRoutes({
      verifier,
      leases: served.leases,
      events: served.events,
      keepaliveSeconds: options.keepaliveSeconds ?? 20,
      serverIdleTimeoutSeconds: 120,
    }),
  )
  app.route(
    "/api/admin/pools",
    adminPoolRoutes({ guard: pass, service: {} as PoolsService, leases: served.leases }),
  )

  return {
    app,
    vend,
    logLines,
    platform,
    accounts,
    pools,
    keys,
    auditEvents,
    leaseRepository,
    vendAccounts,
    verifier,
    /** A `generic-key` account holding `key`, member of `poolId`. */
    async vendAccount(poolIds: readonly string[], label: string, key: string, balance = true) {
      const row = await accounts.create({
        label,
        provider: "generic-key",
        authMaterial: crypt.encrypt(key),
        baseUrl: "https://api.kubeez.test",
        vendProfile: balance
          ? KUBEEZ
          : { service: KUBEEZ.service, authHeader: KUBEEZ.authHeader, authScheme: "raw" },
      })
      for (const poolId of poolIds) {
        const members = await pools.listMembers(poolId)
        await pools.replaceMembers(poolId, [
          ...members.map((member) => ({ accountId: member.accountId })),
          { accountId: row.id },
        ])
      }
      return row
    },
    /** A router key; `pools` scope names `poolIds`. Returns the raw value to present. */
    async routerKey(name: string, scope: "all" | "pools" | "accounts", poolIds: string[] = []) {
      const value = generateRouterKey()
      const row = await keys.create({
        name,
        value: crypt.encrypt(value),
        prefix: routerKeyDisplayPrefix(value) ?? value.slice(0, 17),
        scope,
      })
      if (scope === "pools") await keys.replaceScopeTargets(row.id, { poolIds })
      return value
    },
    /** A response body, typed as the route documents it. */
    async read<T extends LeaseGrant | LeaseView[] | PoolVendStatus | { expiresAt: string }>(
      response: Response,
    ): Promise<T> {
      return (await response.json()) as T
    },
    /** `POST /v1/leases`, typed. */
    async issue(key: string, body: IssueLeaseBody): Promise<LeaseGrant> {
      const response = await this.call("POST", "/v1/leases", key, body)
      return (await response.json()) as LeaseGrant
    },
    call(method: string, path: string, key: string | null, body?: unknown, signal?: AbortSignal) {
      return app.request(path, {
        method,
        headers: {
          ...(key === null ? {} : { authorization: `Bearer ${key}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal }),
      })
    },
  }
}
