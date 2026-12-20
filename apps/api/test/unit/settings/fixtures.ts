import type {
  AuditEventRow,
  AuditListFilter,
  PriceOverrideInput,
  PriceOverrideRow,
  ScheduledTaskName,
  ScheduledTaskOutcome,
  ScheduledTaskRunRow,
} from "@multi-ai-router/db"
import type { RetentionConfig } from "../../../src/config/env"
import type { UsageReportConfig } from "../../../src/config/usage-report"
import type { PriceAccount } from "../../../src/services/cost/coverage"
import {
  createSettingsService,
  type SettingsService,
  type SettingsServiceDeps,
} from "../../../src/services/settings"

/**
 * Doubles for the settings service's four dependencies, none of which is a mock: each one
 * implements the real interface over an array, so a test asserts on the rows the service actually
 * wrote rather than on which methods it happened to call — the house pattern
 * (`apps/api/test/support/memory-store.ts`).
 *
 * Everything the service reads a clock or an environment for is injected, so every test here is a
 * pure function of its fixtures.
 */

export const NOW = new Date("2026-07-25T12:00:00.000Z")
export const MINUTE_MS = 60_000

/** Deliberately not the shipped defaults: a view that hard-coded them would still pass. */
export const RETENTION: RetentionConfig = {
  sessionsHours: 12,
  usageDays: 45,
  usageDailyDays: 365,
  usageReportsDays: 730,
  auditDays: 180,
  taskRunsDays: 30,
  revokedKeysDays: 15,
  oauthStateMinutes: 7,
  orphanConfigDirHours: 12,
  emptyPoolDays: 7,
  sdkTranscriptHours: 24,
}

/**
 * The weekly-report config the settings fixtures run with (issue #229). Deliberately the shipped
 * defaults with delivery off: the panel's boolean and `lastDeliveredAt` are what tests vary.
 */
export const USAGE_REPORT_CONFIG: UsageReportConfig = {
  weekday: 1,
  hourUtc: 0,
  settleMinutes: 30,
  maxRows: 50_000,
  discordWebhookUrl: null,
  maxDeliveryAttempts: 6,
  deliveryTimeoutMs: 15_000,
}

/** What `scheduledTaskIntervals(env)` returns — the same map the running tasks are built from. */
export const INTERVALS: Readonly<
  Record<Exclude<ScheduledTaskName, "pool_roster_check" | "openrouter_price_refresh">, number>
> = {
  janitor_sweep: 60 * MINUTE_MS,
  usage_rollup: 60 * MINUTE_MS,
  oauth_state_purge: 5 * MINUTE_MS,
  quota_floor_refresh: 30 * MINUTE_MS,
  config_dir_reap: 360 * MINUTE_MS,
  sdk_transcript_sweep: 60 * MINUTE_MS,
  admin_session_purge: 30 * MINUTE_MS,
  idle_account_probe: 360 * MINUTE_MS,
  model_catalog_refresh: 60 * MINUTE_MS,
  credential_keepalive: 180 * 1_000,
  login_lifetime_watch: 1440 * MINUTE_MS,
  usage_weekly_report: 60 * MINUTE_MS,
  cooldown_recheck: 60 * MINUTE_MS,
  plan_quota_read: 15 * MINUTE_MS,
  pool_reap: 60 * MINUTE_MS,
  egress_proxy_check: 5 * 60_000,
  balance_read: 30 * MINUTE_MS,
  lease_sweep: 5 * MINUTE_MS,
  vend_refill: 15 * MINUTE_MS,
}

export interface MemoryPrices {
  readonly rows: PriceOverrideRow[]
  list(): Promise<PriceOverrideRow[]>
  replaceAll(rows: readonly PriceOverrideInput[], now: Date): Promise<PriceOverrideRow[]>
}

/** Provider then model, the order the real repository's `ORDER BY` fixes. */
function ordered(rows: readonly PriceOverrideRow[]): PriceOverrideRow[] {
  return [...rows].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  )
}

export function memoryPrices(seed: readonly PriceOverrideInput[] = []): MemoryPrices {
  const rows: PriceOverrideRow[] = seed.map((row, index) => toRow(row, index, NOW))
  const store = {
    rows,
    list: async () => ordered(rows),
    replaceAll: async (next: readonly PriceOverrideInput[], now: Date) => {
      rows.length = 0
      rows.push(...next.map((row, index) => toRow(row, index, now)))
      return ordered(rows)
    },
  }
  return store
}

function toRow(input: PriceOverrideInput, index: number, at: Date): PriceOverrideRow {
  return {
    id: `price-${index}`,
    ...input,
    accountId: input.accountId ?? null,
    createdAt: at,
    updatedAt: at,
  }
}

export type TaskRuns = Partial<Record<ScheduledTaskName, readonly ScheduledTaskRunRow[]>>

export function memoryTasks(runs: TaskRuns = {}) {
  const newest = (rows: readonly ScheduledTaskRunRow[]): ScheduledTaskRunRow | undefined =>
    [...rows].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0]
  let calls = 0
  return {
    /** Repository calls the tasks screen made — one, whatever the number of tasks (01.11). */
    get calls() {
      return calls
    },
    latestPerTask: async () => {
      calls++
      const lastRun = new Map<ScheduledTaskName, ScheduledTaskRunRow>()
      const lastSuccess = new Map<ScheduledTaskName, ScheduledTaskRunRow>()
      for (const [task, rows] of Object.entries(runs) as [
        ScheduledTaskName,
        ScheduledTaskRunRow[],
      ][]) {
        const run = newest(rows)
        if (run !== undefined) lastRun.set(task, run)
        const success = newest(rows.filter((row) => row.outcome === "success"))
        if (success !== undefined) lastSuccess.set(task, success)
      }
      return { lastRun, lastSuccess }
    },
  }
}

export interface RunOptions {
  readonly startedAt: Date
  readonly finishedAt?: Date | null
  readonly outcome?: ScheduledTaskOutcome | null
  readonly itemsProcessed?: number
  readonly error?: string | null
}

export function run(options: RunOptions): ScheduledTaskRunRow {
  return {
    id: `run-${options.startedAt.toISOString()}`,
    task: "janitor_sweep",
    startedAt: options.startedAt,
    finishedAt: options.finishedAt ?? null,
    outcome: options.outcome ?? null,
    itemsProcessed: options.itemsProcessed ?? 0,
    error: options.error ?? null,
  }
}

export function event(options: {
  readonly id: string
  readonly kind: string
  readonly createdAt: Date
  readonly subjectId?: string | null
  readonly detail?: Record<string, unknown> | null
}): AuditEventRow {
  return {
    id: options.id,
    kind: options.kind,
    subjectType: options.subjectId === undefined ? null : "account",
    subjectId: options.subjectId ?? null,
    detail: options.detail ?? null,
    actor: null,
    actorKind: null,
    actorSays: null,
    clientIp: null,
    userAgent: null,
    requestId: null,
    createdAt: options.createdAt,
  }
}

function matches(row: AuditEventRow, filter: AuditListFilter): boolean {
  return (
    (filter.kind === undefined || row.kind === filter.kind) &&
    (filter.actor === undefined || row.actor === filter.actor)
  )
}

export function memoryAuditLog(rows: readonly AuditEventRow[]) {
  const newestFirst = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  return {
    // The filter applies before `limit`, as the repository's SQL predicates do (01.10).
    list: async (limit: number, filter: AuditListFilter = {}) =>
      newestFirst.filter((row) => matches(row, filter)).slice(0, limit),
    listForSubject: async (subjectId: string, limit: number, filter: AuditListFilter = {}) =>
      newestFirst
        .filter((row) => row.subjectId === subjectId && matches(row, filter))
        .slice(0, limit),
  }
}

export interface RecordedAudit {
  readonly kind: string
  readonly subjectType: string
  readonly subjectId: string
  readonly detail?: Record<string, unknown>
}

export function recordingAudit(onRecord: () => void = () => undefined) {
  const events: RecordedAudit[] = []
  return {
    events,
    record: async (recorded: RecordedAudit) => {
      events.push(recorded)
      onRecord()
    },
  }
}

export interface HarnessOptions {
  readonly intervals?: SettingsServiceDeps["intervals"]
  readonly priceAccounts?: () => readonly PriceAccount[]
  readonly prices?: readonly PriceOverrideInput[]
  readonly runs?: TaskRuns
  readonly auditLog?: readonly AuditEventRow[]
  /** A real repository in place of `memoryAuditLog(auditLog)` — the Postgres-backed feed tests. */
  readonly auditEvents?: SettingsServiceDeps["auditEvents"]
  readonly onPricesChanged?: () => Promise<void>
  readonly onAudit?: () => void
  readonly now?: Date
  /** Defaults to null — most fixtures exercise the no-`PUBLIC_URL` deployment. */
  readonly publicUrl?: string | null
  /** Defaults to null — most fixtures exercise the no-Discord-webhook deployment. */
  readonly discordWebhookUrl?: string | null
  /** What the weekly-report panel's `lastDeliveredAt` read answers; null means never delivered. */
  readonly lastDeliveredAt?: Date | null
}

export interface Harness {
  readonly service: SettingsService
  readonly prices: MemoryPrices
  readonly audit: ReturnType<typeof recordingAudit>
  readonly tasks: ReturnType<typeof memoryTasks>
}

export function harness(options: HarnessOptions = {}): Harness {
  const prices = memoryPrices(options.prices)
  const audit = recordingAudit(options.onAudit)
  const tasks = memoryTasks(options.runs)
  const service = createSettingsService({
    claudeTransport: { fastMode: true, fastOnly: true, profile: "checksum" },
    prices,
    priceAccounts: options.priceAccounts,
    scheduledTasks: tasks,
    auditEvents: options.auditEvents ?? memoryAuditLog(options.auditLog ?? []),
    audit,
    usageReports: { lastDeliveredAt: async () => options.lastDeliveredAt ?? null },
    env: {
      retention: RETENTION,
      logLevel: "warn",
      janitorIntervalMinutes: 42,
      publicUrl: options.publicUrl ?? null,
      usageReport: {
        ...USAGE_REPORT_CONFIG,
        discordWebhookUrl: options.discordWebhookUrl ?? null,
      },
    },
    intervals: options.intervals ?? INTERVALS,
    now: () => options.now ?? NOW,
    ...(options.onPricesChanged === undefined ? {} : { onPricesChanged: options.onPricesChanged }),
  })
  return { service, prices, audit, tasks }
}

/** Flushes the microtask queue far enough that a promise blocked on nothing would have settled. */
export async function flush(): Promise<void> {
  for (let tick = 0; tick < 32; tick += 1) await Promise.resolve()
}
