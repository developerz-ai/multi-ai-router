import { expect, test } from "bun:test"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import type { UsageRecord } from "../../../src/services/usage"
import { account, catalog, cipher } from "./fixtures"

/**
 * A recovery permit starts one attempt, so the in-place retry of a dropped connection has nothing
 * to send on a recovering account: the probe failed, once, and the wait would be for nothing.
 */
for (const [name, answer] of [
  ["a reset", () => Promise.reject(new Error("socket hang up"))],
  ["a gateway's fast 503", async () => new Response("reset before headers", { status: 503 })],
] as const) {
  test(`${name} on a recovering account is one failed probe and one upstream call`, async () => {
    const rows: UsageRecord[] = []
    const finished: string[] = []
    const routing = catalog([account("a")])
    const health = createHealthStore({ jitter: () => 0 })
    let calls = 0
    let started = false
    const dispatcher = createDispatcher({
      catalog: routing,
      cipher: cipher(),
      health,
      recovery: {
        catalog: routing,
        quotaStaleAfterMs: 1_000,
        currentSnapshot: () => routing.accounts()[0]?.snapshot,
        hint: () => {},
        forget: () => {},
        prepare: () => ({
          designated: true,
          started: () => started,
          beforeUpstreamStart: () => {
            started = true
          },
          finish: (state) => void finished.push(state),
        }),
      },
      usage: { record: (row) => void rows.push(row) },
      options: {
        // A wait would outlive the test.
        failover: { connectionRetries: 1, connectionRetryMs: 60_000, gatewayRetryWithinMs: 60_000 },
      },
      fetch: () => {
        calls += 1
        return answer()
      },
    })

    const answered = await dispatcher
      .dispatch({
        ingress: "anthropic",
        requestId: "caller",
        key: {
          id: "key",
          name: "offline",
          prefix: "offline",
          scope: { kind: "all" },
          rateLimitRequests: null,
          rateLimitWindowSeconds: null,
          expiresAt: null,
        },
        request: new Request("http://router.test/v1/messages", {
          method: "POST",
          body: JSON.stringify({ model: "claude", max_tokens: 1, messages: [] }),
        }),
      })
      .then(
        (response) => response.status,
        (error: { status?: number }) => error.status,
      )

    expect(answered).toBe(503)
    expect(calls).toBe(1)
    expect(rows).toHaveLength(1)
    expect(finished).toEqual(["failed"])
    expect(health.stateOf("a").breaker).toMatchObject({
      status: "cooling_down",
      consecutiveFailures: 1,
    })
  })
}
