import { expect, test } from "bun:test"
import { createHealthStore, planCandidates } from "../../../src/services/dataplane"
import { runChain } from "../../../src/services/dataplane/chain"
import type { RecoveryAttempt } from "../../../src/services/dataplane/recovery-access"
import { createRuntime } from "../../../src/services/dataplane/runtime"
import { catalog, cipher, clock, NOW, subscriptionAccount } from "../dataplane/fixtures"
import { candidate } from "../routing/fixtures"

/**
 * A designated request can wait minutes for a Claude concurrency slot before anything is sent. Its
 * client leaving there must hand back what it held, or the account sits out the whole hold.
 */
for (const consumed of [false, true]) {
  test(`a client that leaves before the upstream starts frees the probe (permit consumed=${consumed})`, async () => {
    const upstream = subscriptionAccount("a")
    const c = catalog([upstream])
    const probe = { ...candidate(upstream.snapshot), halfOpen: true }
    const plan = planCandidates([probe], c, "anthropic", "messages")
    const testClock = clock()
    const health = createHealthStore({ jitter: () => 0 })
    const earlier = new Date(NOW.getTime() - 60_000)
    health.recordFailure("a", { kind: "rate-limited", message: "429" }, earlier)
    const client = new AbortController()
    const finished: string[] = []
    const attempt: RecoveryAttempt = {
      designated: true,
      started: () => consumed,
      finish: (state) => void finished.push(state),
    }
    const runtime = createRuntime({
      health,
      cipher: cipher(),
      call: () => Promise.reject(new Error("must not fetch")),
      // Queued at the concurrency gate until the client goes away.
      invokeSdk: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
          client.abort()
        }),
      sessionKeySource: "fingerprint",
      clock: testClock,
      timeoutMs: 30_000,
      record: () => undefined,
      correlationId: crypto.randomUUID(),
      clientRequestId: null,
      apiKeyId: crypto.randomUUID(),
      sessionKey: "session",
      model: "claude",
      ingressDialect: "anthropic",
      operation: "messages",
      requestStarted: 0,
      recovery: {
        quotaStaleAfterMs: 1000,
        catalog: c,
        currentSnapshot: () => upstream.snapshot,
        hint: () => undefined,
        prepare: () => attempt,
        forget: () => undefined,
      },
    })
    const body = JSON.stringify({ model: "claude", max_tokens: 1, messages: [] })

    await expect(
      runChain({
        runtime,
        plan: plan.servable,
        request: new Request("https://router.test/v1/messages", {
          method: "POST",
          body,
          signal: client.signal,
        }),
        bodyBytes: new TextEncoder().encode(body),
        modelSpan: null,
        translation: { created: 0, model: "claude", fallbackId: "fallback" },
        translated: {
          includeUsage: () => false,
          clientStreams: () => false,
          structuredOutput: () => false,
          promptCacheKey: () => undefined,
          surfaceDropped: () => [],
          bodyFor: () => new TextEncoder().encode(body),
        },
        failover: undefined,
        log: undefined,
      }),
    ).rejects.toThrow()

    // It was the probe: the hold was taken, and has to be back.
    expect(health.probeStats().admitted).toBe(1)
    expect(health.admitProbe("a", testClock.now()).admitted).toBe(true)
    expect(finished).toEqual(consumed ? ["abandoned"] : [])
  })
}
