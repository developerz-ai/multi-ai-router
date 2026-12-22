import { expect, test } from "bun:test"
import { databaseUrl, globalRecoveryFixture } from "./global-recovery-fixture"

/**
 * A client that leaves in the middle of a recovery probe proves nothing about the account, so it
 * must not cost the account the recovery cooldown. Nor may a queue of leaving clients become a
 * stream of calls to an account that never answers.
 */
const INTERVAL_MS = 50
type Fixture = Awaited<ReturnType<typeof globalRecoveryFixture>>

const hangs = (request: Request) =>
  new Promise<Response>((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
  })
const answers = () =>
  Response.json({
    id: "fixture",
    type: "message",
    role: "assistant",
    model: "glm-4.7",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
  })

/** An account whose cooldown has just run out: nothing but a recovery probe brings it back. */
async function recovering(f: Fixture) {
  await f.accounts.upsertQuotaWindow(f.account.id, {
    window: "five_hour",
    utilization: 0.1,
    utilizationSource: "continuous",
    resetsAt: new Date(Date.now() + 3_600_000),
    resetSource: "provider-reported",
    lastCheckedAt: new Date(),
  })
  await f.first.catalog.refresh()
  const past = new Date(Date.now() - 60_000)
  f.first.health.recordFailure(f.account.id, { kind: "rate-limited", message: "429" }, past)
  f.first.components.coordinator.start()
}

/** One client that asks, waits for its call to reach the upstream, and leaves. */
async function leavesMidCall(f: Fixture, reached: () => Promise<void>) {
  const client = new AbortController()
  const asked = f.first.dispatch(client.signal).catch(() => undefined)
  await Promise.race([reached(), asked])
  client.abort()
  await asked
}

test.skipIf(!databaseUrl)(
  "a healthy account whose first recovery client leaves serves the very next request",
  async () => {
    let arrived = Promise.withResolvers<void>()
    let starts = 0
    const f = await globalRecoveryFixture(
      (request) => {
        starts++
        arrived.resolve()
        return starts === 1 ? hangs(request) : Promise.resolve(answers())
      },
      // The cooldown is far past what the next request may wait, so only an immediate permit serves.
      {
        env: { RECOVERY_COORDINATOR_INTERVAL_MS: INTERVAL_MS, RECOVERY_COOLDOWN_MS: 600_000 },
        requestWaitMs: 5_000,
      },
    )
    try {
      await recovering(f)
      await leavesMidCall(f, () => arrived.promise)
      arrived = Promise.withResolvers<void>()
      expect(starts).toBe(1)

      const next = await f.first.dispatch()
      expect(next.status).toBe(200)
      await next.text()
      expect(starts).toBe(2)
      expect(f.first.health.stateOf(f.account.id).breaker.status).toBe("active")
    } finally {
      await f.close()
    }
  },
  20_000,
)

test.skipIf(!databaseUrl)(
  "clients that keep leaving a dead account reach it a bounded number of times per cooldown",
  async () => {
    const cooldownMs = 3_200
    let arrived = Promise.withResolvers<void>()
    let starts = 0
    const f = await globalRecoveryFixture(
      (request) => {
        starts++
        arrived.resolve()
        return hangs(request)
      },
      {
        env: { RECOVERY_COORDINATOR_INTERVAL_MS: INTERVAL_MS, RECOVERY_COOLDOWN_MS: cooldownMs },
        requestWaitMs: cooldownMs,
      },
    )
    try {
      await recovering(f)
      const until = performance.now() + cooldownMs
      while (performance.now() < until) {
        await leavesMidCall(f, () => arrived.promise)
        arrived = Promise.withResolvers<void>()
      }
      // One at once, then waits of 50, 100, ... 1600 ms: six of them fill the cooldown.
      expect(starts).toBeGreaterThan(2)
      expect(starts).toBeLessThanOrEqual(8)
      // Leaving is never a strike.
      expect(f.first.health.stateOf(f.account.id).breaker.consecutiveFailures).toBe(1)
    } finally {
      await f.close()
    }
  },
  20_000,
)
