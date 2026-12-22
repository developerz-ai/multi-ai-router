import { isRouterError } from "@multi-ai-router/core"
import {
  type ApiKeyRepository,
  type ApiKeyRow,
  accountRecoveries,
  createAccountRepository,
  createCatalogSnapshotRepository,
  createDatabase,
  defaultMigrationsFolder,
  runMigrations,
} from "@multi-ai-router/db"
import { eq } from "drizzle-orm"
import { createRecoveryComponents, recoveryProbeSender } from "../../src/composition/recovery"
import { readRecoveryEnv } from "../../src/config/recovery"
import { createLogger } from "../../src/logging/logger"
import { createRecheckService } from "../../src/services/accounts/recheck"
import { createTestNowService } from "../../src/services/accounts/test-now"
import { createRoutingCatalog, loadCatalog } from "../../src/services/catalog"
import { createCredentialCipher } from "../../src/services/crypto/cipher"
import {
  createDispatcher,
  createHealthStore,
  type FetchLike,
  type VerifiedKey,
} from "../../src/services/dataplane"
import { accountHealthFacts } from "../../src/services/dataplane/health-observation"
import type { RecoveryProbeSend } from "../../src/services/dataplane/recovery-probe"

/** The real recovery components against Postgres, with a mocked upstream and no client unless asked. */
export const databaseUrl = process.env.DATABASE_URL ?? ""
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `RECOVERY_MAXIMUM_OUTCOME_MS`. Several times any wait a test spends with a permit `issued`: a
 * shared runner can stall the coordinator well past 300 ms between two ticks.
 */
export const OUTCOME_BOUND_MS = 6_000

/** Resolves as soon as `condition` holds; fails the test, naming what never came, after `withinMs`. */
export async function until(
  what: string,
  condition: () => boolean,
  withinMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + withinMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}

/** Idempotent, and the same schema every time: applied once for the file, not once per fixture. */
let migrated: Promise<unknown> | undefined
const migrate = () => {
  migrated ??= runMigrations({ url: databaseUrl, migrationsFolder: defaultMigrationsFolder() })
  return migrated
}

/** What a z.ai account's default surface (Anthropic Messages) answers. */
export function completion(): Response {
  return new Response(
    JSON.stringify({
      id: "fixture",
      type: "message",
      role: "assistant",
      model: "glm-4.6",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
    }),
    { headers: { "content-type": "application/json" } },
  )
}

/** Key scopes as the reach reads them, without leaving rows behind in a shared database. */
function keysReaching(
  reach: "all" | "none",
): Pick<ApiKeyRepository, "list" | "listTargetsForKeys"> {
  const key = { id: crypto.randomUUID(), scope: "all", revoked: false, expiresAt: null }
  return {
    list: async () => (reach === "all" ? [key as unknown as ApiKeyRow] : []),
    listTargetsForKeys: async () => ({ pools: [], accounts: [] }),
  }
}

export async function routerProbeFixture(
  fetch: FetchLike,
  options: {
    attach?: boolean
    graceMs?: number
    cooldownMs?: number
    reach?: "all" | "none"
    testNowCooldownSeconds?: number
    backoffMs?: number
    provider?: "zai" | "anthropic-oauth"
    supportedModels?: string[]
    /** What a waiting client may spend (`RECOVERY_REQUEST_WAIT_MS`, `RECOVERY_PROBE_WAIT_MS`); absent, none. */
    waitMs?: { request: number; probe: number }
  } = {},
) {
  await migrate()
  const handle = createDatabase({ url: databaseUrl, maxConnections: 4 })
  let clockOffset = 0
  const accounts = createAccountRepository(handle.db)
  const cipher = createCredentialCipher({ key: new Uint8Array(32).fill(7) })
  const account = await accounts.create({
    label: "router recovery probe integration",
    provider: options.provider ?? "zai",
    ...(options.provider === "anthropic-oauth"
      ? // Unique per run: `config_dir` is unique, and a fixture path reused across runs makes the
        // insert collide with a row a previous aborted run left behind, which is not the failure
        // this test is about.
        { configDir: `/nonexistent/router-probe-${crypto.randomUUID()}` }
      : { authMaterial: cipher.encrypt("fixture-key") }),
    ...(options.supportedModels === undefined ? {} : { supportedModels: options.supportedModels }),
  })
  const lines: string[] = []
  const logger = createLogger({ level: "info", write: (line) => lines.push(line) })
  // A breaker clock far longer than any wait below, so only a real hold-off can explain silence.
  const health = createHealthStore({ jitter: () => 0, baseBackoffMs: options.backoffMs ?? 60_000 })
  let components: ReturnType<typeof createRecoveryComponents> | undefined
  const catalog = createRoutingCatalog({
    load: () => loadCatalog(createCatalogSnapshotRepository(handle.db)),
    refreshIntervalMs: 1000,
    // In the order `composition/warm-state.ts` does it.
    onInstalled: (rows) => {
      components?.reconcile(rows)
      for (const row of rows) health.reconcile(row.id, accountHealthFacts(row))
    },
  })
  const config = readRecoveryEnv({
    RECOVERY_MAXIMUM_OUTCOME_MS: OUTCOME_BOUND_MS,
    RECOVERY_REQUEST_WAIT_MS: options.graceMs ?? 0,
    ...(options.waitMs === undefined ? {} : { RECOVERY_PROBE_WAIT_MS: options.waitMs.probe }),
    ...(options.cooldownMs === undefined ? {} : { RECOVERY_COOLDOWN_MS: options.cooldownMs }),
  }).recovery
  components = createRecoveryComponents({
    database: handle.db,
    accounts,
    health,
    catalog,
    keys: keysReaching(options.reach ?? "all"),
    reachTtlMs: 1000,
    config,
    logger,
    now: () => new Date(Date.now() + clockOffset),
    probeModels: { zai: "glm-4.6", "anthropic-oauth": "claude-haiku-4-5-20251001" },
  })
  await catalog.refresh()
  // Every verdict a probe or a client request hands the coordinator, counted where it arrives.
  let verdicts = 0
  const { coordinator } = components
  const recordOutcome = coordinator.recordOutcome.bind(coordinator)
  coordinator.recordOutcome = (outcome) => {
    verdicts++
    return recordOutcome(outcome)
  }
  const audits: unknown[] = []
  // No `sdkProbe`: a Claude subscription here is an account the transport cannot test.
  const testNow = createTestNowService({
    accounts,
    cipher,
    audit: {
      record: async (event) => {
        audits.push(event.detail)
      },
    },
    cooldownSeconds: options.testNowCooldownSeconds ?? 0,
    timeoutMs: 10_000,
    now: () => new Date(),
    fetch,
    health,
  })
  const recheck = createRecheckService({
    accounts,
    recovery: components.repository,
    // The re-check's generation carries this as its `nextAllowedAt`: the same span as the outcome
    // bound, so `pastBounds` is past both and an expired permit is reopenable when it says so.
    cooldownSeconds: OUTCOME_BOUND_MS / 1_000,
    audit: { record: async () => {} },
    refreshCatalog: () => catalog.refreshAfterMutation(),
    onRecoveryRequested: (id) => components?.coordinator.demand(id),
  })
  const dispatcher = createDispatcher({
    catalog,
    health,
    cipher,
    usage: { record: () => {} },
    fetch,
    recovery: components.access,
    ...(options.waitMs === undefined
      ? {}
      : {
          options: {
            recoveryWait: {
              budgetMs: options.waitMs.request,
              probeBudgetMs: options.waitMs.probe,
              intervalMs: config.intervalMs,
            },
          },
        }),
  })
  const key: VerifiedKey = {
    id: crypto.randomUUID(),
    name: "test",
    prefix: "test",
    scope: { kind: "accounts", accountIds: [account.id] },
    rateLimitRequests: null,
    rateLimitWindowSeconds: null,
    expiresAt: null,
  }
  const dispatch = (extra: { stream?: boolean; model?: string } = {}) =>
    dispatcher
      .dispatch({
        ingress: "openai-chat",
        key,
        requestId: crypto.randomUUID(),
        request: new Request("https://router.test/v1/chat/completions", {
          method: "POST",
          body: JSON.stringify({
            model: "glm-4.6",
            messages: [{ role: "user", content: "ping" }],
            ...extra,
          }),
        }),
      })
      .catch((error) => {
        if (isRouterError(error)) return new Response(error.message, { status: error.status })
        throw error
      })
  // Exactly as `composition/index.ts` wires it.
  const attach = (sender: RecoveryProbeSend = recoveryProbeSender(testNow)) =>
    components?.probe.attach(sender)
  if (options.attach !== false) attach()
  const recovery = async () =>
    (await loadCatalog(createCatalogSnapshotRepository(handle.db))).accounts.find(
      (candidate) => candidate.id === account.id,
    )?.recovery
  return {
    account,
    expire: async () => {
      clockOffset += OUTCOME_BOUND_MS + 100
      await handle.db
        .update(accountRecoveries)
        .set({
          issuedAt: new Date(Date.now() - OUTCOME_BOUND_MS - 100),
          nextAllowedAt: new Date(0),
        })
        .where(eq(accountRecoveries.accountId, account.id))
    },
    components,
    health,
    recheck,
    testNow,
    dispatch,
    recovery,
    attach,
    lines,
    audits,
    verdicts: () => verdicts,
    async close() {
      await components?.coordinator.stop()
      await accounts.delete(account.id)
      await handle.close()
    },
  }
}

export function expireCooldown(f: Awaited<ReturnType<typeof routerProbeFixture>>) {
  const now = Date.now()
  f.health.recordFailure(
    f.account.id,
    { kind: "rate-limited", status: 429, message: "limited", resetsAt: new Date(now - 1) },
    new Date(now - 60_000),
  )
}
