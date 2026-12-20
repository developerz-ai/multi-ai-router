import { VERSION } from "@multi-ai-router/core"
import type {
  AuditRepository,
  PriceOverrideRepository,
  PriceOverrideRow,
  ScheduledTaskName,
  ScheduledTaskRepository,
  UsageReportRepository,
} from "@multi-ai-router/db"
import { PriceOverrideAccountConflict, scheduledTask } from "@multi-ai-router/db"
import type { Env } from "../../config/env"
import { AUDIT_KINDS, AUDIT_SUBJECTS, type AuditRecorder } from "../admin"
import { type AdminResult, invalid, ok } from "../admin/result"
import { listShippedRates, PRICE_SOURCES, PRICE_TABLE_AS_OF } from "../cost"
import { priceLookupForRows } from "../cost/book"
import { type PriceAccount, unpricedModels } from "../cost/coverage"
import { diffPriceOverrides, PRICE_OVERRIDES_SETTING, priceOverrideAuditDetail } from "./audit"
import {
  type AuditQuery,
  type AuditView,
  type SettingsView,
  type TaskHealthView,
  toAuditEventView,
  toPriceOverrideView,
  toPriceRateView,
  type UpdatePriceOverridesInput,
} from "./schema"
import { toTaskStatusView } from "./tasks"

/**
 * The settings screen, server side.
 *
 * **One service for three reads, not three services.** Configuration, background-task health and
 * the activity feed are one screen and one operator question — *"is this deployment set up and
 * running the way I think it is?"* — and splitting them would put three near-identical dependency
 * bundles in the composition root to answer it. They are separate *routes* because they refresh at
 * different rates: the config is static, task health ticks, and the feed is paged.
 *
 * Only one of the four operations writes, and only to the price table. Everything else on this
 * screen is environment configuration, read at boot and never mutable from the console
 * (CLAUDE.md non-negotiable 11).
 */

export interface SettingsService {
  read(): Promise<AdminResult<SettingsView>>
  update(input: UpdatePriceOverridesInput): Promise<AdminResult<SettingsView>>
  tasks(): Promise<AdminResult<TaskHealthView>>
  audit(query: AuditQuery): Promise<AdminResult<AuditView>>
}

export interface SettingsServiceDeps {
  readonly claudeTransport: SettingsView["claudeTransport"]
  readonly priceAccounts?: () => readonly PriceAccount[]
  readonly prices: Pick<PriceOverrideRepository, "list" | "replaceAll">
  readonly scheduledTasks: Pick<ScheduledTaskRepository, "latestPerTask">
  /** Read-only. The audit log is append-only, and this service reads it through two methods. */
  readonly auditEvents: Pick<AuditRepository, "list" | "listForSubject">
  readonly audit: AuditRecorder
  /** A full `Env` satisfies this, so the composition root passes `env` straight through. */
  readonly env: Pick<
    Env,
    "retention" | "logLevel" | "janitorIntervalMinutes" | "publicUrl" | "usageReport"
  >
  /**
   * One read for the settings screen's weekly-report panel (issue #229): the newest stored
   * delivery instant. Whether the webhook is configured comes from env — the URL itself is a
   * credential and never reaches a view, only the boolean.
   */
  readonly usageReports: Pick<UsageReportRepository, "lastDeliveredAt">
  /**
   * Each task's cadence in milliseconds — `taskHealthIntervals(env)`: the map of every cadence this
   * process is actually running, including `pool_roster_check` when a roster configured it.
   * Injected rather than re-derived from `Env` here, so the screen cannot judge health against a
   * schedule nobody is running.
   */
  readonly intervals: Readonly<Partial<Record<ScheduledTaskName, number>>>
  readonly now: () => Date
  /**
   * Bound to the warm price book's `refresh()`. Awaited before `update` resolves, so a saved
   * override is already pricing requests by the time the console sees the response — the same
   * read-after-write guarantee `services/admin/coherence.ts` gives the routing catalog, and
   * affordable for the same reason: no latency budget applies to the admin plane.
   */
  readonly onPricesChanged?: () => Promise<void>
}

export function createSettingsService(deps: SettingsServiceDeps): SettingsService {
  const view = (
    overrides: readonly PriceOverrideRow[],
    lastDeliveredAt: Date | null,
  ): SettingsView => {
    const accounts = deps.priceAccounts?.() ?? []
    return {
      version: VERSION,
      claudeTransport: {
        fastMode: deps.claudeTransport.fastMode,
        fastOnly: deps.claudeTransport.fastOnly,
        profile: deps.claudeTransport.profile,
      },
      retention: deps.env.retention,
      logLevel: deps.env.logLevel,
      janitorIntervalMinutes: deps.env.janitorIntervalMinutes,
      publicUrl: deps.env.publicUrl,
      usageReport: {
        discordWebhookConfigured: deps.env.usageReport.discordWebhookUrl !== null,
        lastDeliveredAt: lastDeliveredAt?.toISOString() ?? null,
      },
      prices: {
        shippedAsOf: PRICE_TABLE_AS_OF,
        sources: PRICE_SOURCES,
        accounts,
        unpriced: unpricedModels(accounts, priceLookupForRows(overrides)),
        shipped: listShippedRates().map(toPriceRateView),
        overrides: overrides.map(toPriceOverrideView),
      },
    }
  }

  return {
    read: async () => {
      const [overrides, lastDeliveredAt] = await Promise.all([
        deps.prices.list(),
        deps.usageReports.lastDeliveredAt(),
      ])
      return ok(view(overrides, lastDeliveredAt))
    },

    update: async (input) => {
      // Read before write, so the audit event can say how much moved. One extra query on a screen
      // an operator saves by hand; the alternative is an event that says only "something changed".
      const before = await deps.prices.list()
      let after: PriceOverrideRow[]
      try {
        after = await deps.prices.replaceAll(input.priceOverrides, deps.now())
      } catch (error) {
        if (error instanceof PriceOverrideAccountConflict)
          return invalid(
            "The price account is missing or its provider does not match",
            error.reason,
          )
        throw error
      }

      await deps.onPricesChanged?.()

      // The subject is the setting's name, not a row id: a setting has no row, and a stable name is
      // what keeps the console's subject filter able to separate one setting from another.
      await deps.audit.record({
        kind: AUDIT_KINDS.settingsChanged,
        subjectType: AUDIT_SUBJECTS.settings,
        subjectId: PRICE_OVERRIDES_SETTING,
        detail: priceOverrideAuditDetail(diffPriceOverrides(before, after)),
      })

      // Rendered from what the write returned rather than re-read: the row set is already in hand,
      // and a second read could disagree with what this request just stored.
      return ok(view(after, await deps.usageReports.lastDeliveredAt()))
    },

    tasks: async () => {
      // One reading of the clock for the whole screen: two would let one task be judged against a
      // later instant than the one beside it.
      const now = deps.now()
      // Two statements for the whole screen, not two per task (01.11).
      const latest = await deps.scheduledTasks.latestPerTask()
      // Configured tasks appear even before their first run; persistence-only names have no cadence.
      const statuses = scheduledTask.enumValues.flatMap((task) => {
        const intervalMs = deps.intervals[task]
        if (intervalMs === undefined) return []
        return [
          toTaskStatusView({
            task,
            lastRun: latest.lastRun.get(task),
            lastSuccess: latest.lastSuccess.get(task),
            intervalMs,
            now,
          }),
        ]
      })
      return ok({ tasks: statuses })
    },

    audit: async (query) => {
      // `kind` and `actor` are repository predicates (01.10): filtered in SQL, so an older event
      // that matches is never hidden behind `limit` newer rows that do not.
      const filter = {
        ...(query.kind === undefined ? {} : { kind: query.kind }),
        ...(query.actor === undefined ? {} : { actor: query.actor }),
      }
      const rows =
        query.subjectId === undefined
          ? await deps.auditEvents.list(query.limit, filter)
          : await deps.auditEvents.listForSubject(query.subjectId, query.limit, filter)
      return ok({ events: rows.map(toAuditEventView), limit: query.limit })
    },
  }
}
