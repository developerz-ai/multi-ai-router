import { describe, expect, test } from "bun:test"
import { createFailoverTracker, type FailoverHop } from "../../../src/observability/failovers"
import { attemptRecord } from "../../../src/services/dataplane/records"
import type { UsageRecord } from "../../../src/services/usage"

const AT = new Date("2026-12-22T10:00:00.000Z")

function row(attempt: number, over: Partial<UsageRecord>): UsageRecord {
  return {
    ...attemptRecord({
      correlationId: "request",
      attempt,
      apiKeyId: "key",
      accountId: "a",
      poolId: "pool",
      provider: "nvidia",
      sessionKey: null,
      model: "m",
      upstreamModel: "m",
      timing: { startedAt: AT, finishedAt: AT, latencyMs: 1, totalMs: 1, upstreamMs: 1 },
      outcome: "quota_exhausted",
      streamed: false,
      httpStatus: 429,
      errorClass: null,
    }),
    ...over,
  }
}

/** The router's own answer after the attempts: it names no account (`request-accounting.ts`). */
const refusal = (attempt: number) =>
  row(attempt, { accountId: null, poolId: null, provider: null, httpStatus: null })

function hops(rows: readonly UsageRecord[]): FailoverHop[] {
  const counted: FailoverHop[] = []
  const settle = createFailoverTracker((hop) => void counted.push(hop))
  for (const one of rows) settle(one)
  return counted
}

const HOP: FailoverHop = { pool_id: "pool", from_provider: "nvidia", reason: "rate_limited" }

describe("router_failovers_total", () => {
  test("a router refusal after a chain that never moved counts no hop", () => {
    expect(hops([row(1, {}), refusal(2)])).toEqual([])
  })

  test("a real hop counts once, with or without a refusal behind it", () => {
    const moved = [row(1, {}), row(2, { accountId: "b", provider: "openrouter" })]
    expect(hops(moved)).toEqual([HOP])
    expect(hops([...moved, refusal(3)])).toEqual([HOP])
  })

  test("asking the same account again is no hop, and leaving it afterwards is one", () => {
    const again = row(1, { outcome: "upstream_error" })
    expect(hops([row(1, {}), again])).toEqual([])
    expect(hops([row(1, {}), row(1, { outcome: "success" })])).toEqual([])
    expect(hops([row(1, {}), again, row(2, { accountId: "b" })])).toEqual([
      { ...HOP, reason: "upstream_error" },
    ])
  })

  test("a row between two accounts that reached neither does not hide the hop", () => {
    expect(hops([row(1, {}), refusal(2), row(3, { accountId: "b", outcome: "success" })])).toEqual([
      HOP,
    ])
  })
})
