import { describe, expect, test } from "bun:test"
import type { ProviderId } from "@multi-ai-router/core"
import { createMetrics } from "../../../src/observability"

const NOW = new Date("2026-12-21T12:00:00.000Z")

/** One account with its weekly window 90 % spent. */
function spent(id: string, provider: ProviderId) {
  return {
    id,
    label: id,
    provider,
    status: "active",
    breakerPhase: "closed",
    credentialRejected: false,
    quotaWindows: [
      {
        window: "seven_day" as const,
        utilization: 0.9,
        utilizationSource: "continuous" as const,
        resetSource: "unknown" as const,
        lastCheckedAt: NOW,
      },
    ],
  }
}

describe("router_quota_utilization", () => {
  test("names the provider, so an alert can leave one kind of seat out without listing account ids", () => {
    const metrics = createMetrics({ now: () => NOW })
    metrics.setAccounts([spent("claude", "anthropic-oauth"), spent("gpt", "openai-oauth")])

    expect(
      metrics
        .expose()
        .split("\n")
        .filter((line) => line.startsWith("router_quota_utilization{")),
    ).toEqual([
      'router_quota_utilization{account_id="claude",provider="anthropic-oauth",window="seven_day"} 0.9',
      'router_quota_utilization{account_id="gpt",provider="openai-oauth",window="seven_day"} 0.9',
    ])
  })
})
