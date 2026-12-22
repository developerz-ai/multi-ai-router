import { beforeAll, describe, expect, test } from "bun:test"
import type { UsageRecordInsert } from "@multi-ai-router/db"
import { createUsageRecentRepository } from "@multi-ai-router/db"
import { Hono, type MiddlewareHandler } from "hono"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "../../../../packages/db/test/integration/usage-history-fixture"
import { createLogger } from "../../src/logging/logger"
import type { AdminAuthEnv } from "../../src/middleware/adminAuth"
import { errorHandler, notFoundHandler } from "../../src/middleware/errorHandler"
import { requestId } from "../../src/middleware/requestId"
import { ADMIN_USAGE_BASE_PATH, adminUsageRoutes } from "../../src/routes/admin/usage"
import { createUsageService } from "../../src/services/usage-read"
import type { AppEnv } from "../../src/types"
import {
  unreachableReportDelivery,
  unreachableUsageReports,
} from "../support/unreachable-usage-reports"

/**
 * The two Usage-calendar figures `GET /api/admin/usage` serves, against a real PostgreSQL 18:
 * metered and notional spend on every series bucket, and rate-limited attempts by UTC weekday and
 * hour. Seeded through the real batch writer, read through the real snapshot, served by the real
 * mount — the only stub is the admin guard.
 */
const fixture = usageHistoryFixture()
const NOW = new Date("2026-07-24T12:00:00.000Z")
// 1984-01-02 is a Monday. Three whole days, so the series is day-bucketed and reads the rollup.
const RANGE = "from=1984-01-02T00:00:00.000Z&to=1984-01-05T00:00:00.000Z"

interface CalendarBody {
  readonly bucket: string
  readonly totals: { readonly costMetered: string; readonly costNotional: string }
  readonly series: readonly {
    readonly at: string
    readonly requests: number
    readonly errors: number
    readonly costMetered: string
    readonly costNotional: string
  }[]
  readonly failures: {
    readonly byOutcome: readonly { readonly outcome: string; readonly attempts: number }[]
    readonly quotaExhaustedByHour: readonly (readonly number[])[]
  }
}

function attempt(at: string, over: Partial<UsageRecordInsert> = {}): UsageRecordInsert {
  return historyAttempt({ createdAt: new Date(at), model: "calendar-model", ...over })
}

/** A failure row: no tokens, no price, and a terminal that says why. */
function failed(at: string, outcome: "quota_exhausted" | "credits_exhausted") {
  return attempt(at, {
    outcome,
    tokensIn: 0,
    tokensOut: 0,
    costEstimate: null,
    costBasis: "unknown",
  })
}

beforeAll(async () => {
  if (!historyUrl) return
  const rows = [
    attempt("1984-01-02T10:00:00Z", { costEstimate: "0.250000", costBasis: "metered" }),
    attempt("1984-01-02T11:00:00Z", { costEstimate: "1.500000", costBasis: "notional" }),
    failed("1984-01-03T14:20:00Z", "quota_exhausted"),
    failed("1984-01-03T14:40:00Z", "quota_exhausted"),
    failed("1984-01-04T03:00:00Z", "credits_exhausted"),
  ]
  await fixture.usage().insertBatch({
    attempts: rows,
    terminals: rows.map((row) =>
      historyTerminal(row, {
        outcome: row.outcome ?? "success",
        settledAt: row.createdAt,
        responseStatus: row.outcome === "success" ? 200 : 429,
      }),
    ),
  })
})

function app() {
  const db = fixture.db()
  const service = createUsageService({
    exportMaxRows: 50_000,
    history: fixture.history(),
    recent: createUsageRecentRepository(db),
    labels: async () => ({ keys: new Map(), accounts: new Map(), pools: new Map() }),
    now: () => NOW,
    breakdownMaxRows: 100,
  })
  const allow: MiddlewareHandler<AdminAuthEnv> = async (c, next) => {
    c.set("adminSession", {
      id: "session-1",
      username: "admin",
      csrfToken: "csrf",
      createdAtMs: NOW.getTime(),
      lastSeenAtMs: NOW.getTime(),
      idleExpiryMs: 60 * 60 * 1000,
      absoluteExpiryMs: 12 * 60 * 60 * 1000,
    })
    await next()
  }
  const hono = new Hono<AppEnv>()
  hono.use("*", requestId())
  hono.onError(errorHandler(createLogger({ level: "error", write: () => {} })))
  hono.notFound(notFoundHandler())
  hono.route(
    ADMIN_USAGE_BASE_PATH,
    adminUsageRoutes({
      guard: allow,
      service,
      reports: unreachableUsageReports(),
      delivery: unreachableReportDelivery(),
    }),
  )
  return hono
}

async function calendar(): Promise<CalendarBody> {
  const response = await app().request(`${ADMIN_USAGE_BASE_PATH}?${RANGE}`)
  expect(response.status).toBe(200)
  return (await response.json()) as CalendarBody
}

describe.skipIf(!historyUrl)("GET /api/admin/usage — the calendar's figures", () => {
  test("every day bucket carries metered and notional spend, never one figure", async () => {
    const body = await calendar()
    const day = (iso: string) => body.series.find((point) => point.at === iso)

    expect(body.bucket).toBe("day")
    // Money crosses as numeric text, never a float: a number here would round spend through JSON.
    // Three whole days: `to` is exclusive, so its midnight opens no fourth, empty-looking day.
    expect(body.series.map((point) => point.at.slice(0, 10))).toEqual([
      "1984-01-02",
      "1984-01-03",
      "1984-01-04",
    ])
    for (const point of body.series) {
      expect(typeof point.costMetered).toBe("string")
      expect(typeof point.costNotional).toBe("string")
    }
    expect(typeof body.totals.costMetered).toBe("string")
    expect(typeof body.totals.costNotional).toBe("string")
    const monday = day("1984-01-02T00:00:00.000Z")
    expect(Number(monday?.costMetered)).toBe(0.25)
    expect(Number(monday?.costNotional)).toBe(1.5)
    // The forbidden figure: the two spends added together, on any bucket or the total.
    expect(body.series.some((point) => Number(point.costMetered) === 1.75)).toBe(false)
    expect(Number(body.totals.costMetered)).toBe(0.25)
    expect(Number(body.totals.costNotional)).toBe(1.5)
    // A day of failures only spends nothing, and still says so with both figures.
    const tuesday = day("1984-01-03T00:00:00.000Z")
    expect(tuesday?.errors).toBe(2)
    expect([Number(tuesday?.costMetered), Number(tuesday?.costNotional)]).toEqual([0, 0])
    // The per-day spends add up to the window's total, metered with metered only.
    const metered = body.series.reduce((sum, point) => sum + Number(point.costMetered), 0)
    expect(metered).toBe(0.25)
  })

  test("rate-limited attempts land on their UTC weekday and hour; credits never do", async () => {
    const body = await calendar()
    const grid = body.failures.quotaExhaustedByHour

    expect(grid).toHaveLength(7)
    expect(grid.every((row) => row.length === 24)).toBe(true)
    // Tuesday is row 1; both 14:xx attempts share the 14:00 cell.
    expect(grid[1]?.[14]).toBe(2)
    expect(grid.flat().reduce((sum, n) => sum + n, 0)).toBe(2)
    // The split beside it still reads one count per outcome, quota and credits apart.
    expect(body.failures.byOutcome).toEqual([
      { outcome: "quota_exhausted", attempts: 2 },
      { outcome: "credits_exhausted", attempts: 1 },
    ])
  })
})
