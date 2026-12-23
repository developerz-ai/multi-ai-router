import { describe, expect, test } from "bun:test"
import type { AccountStatus, QuotaWindowState } from "@multi-ai-router/core"
import { type AccountBreakerRow, credentialFingerprint } from "@multi-ai-router/db"
import type { RateLimitSignal } from "../../../src/providers"
import { buildSnapshot, createHealthStore, overlayHealth } from "../../../src/services/dataplane"
import type { BreakerState } from "../../../src/services/routing"
import { account, catalog, NOW } from "./fixtures"

/**
 * The health snapshot the pure selection functions read.
 *
 * The invariant that matters most: `cooling_down` and `exhausted` are never conflated. One carries
 * a reset instant a clock will pass; the other carries none, by definition, so nothing can retry it
 * on a timer.
 */

function signal(overrides: Partial<RateLimitSignal> = {}): RateLimitSignal {
  return { limited: false, resetSource: "unknown", windows: [], ...overrides }
}

describe("health store", () => {
  test("newer durable evidence cannot be erased by an old acknowledgment or catalog", () => {
    const facts = {
      lifecycleVersion: 0,
      healthRecoveryVersion: 0,
      authRecoveryVersion: 0,
      authMaterial: null,
      status: "active" as const,
    }
    const row: AccountBreakerRow = {
      accountId: "a",
      revision: 1,
      ...facts,
      credentialFingerprint: credentialFingerprint(null),
      status: "cooling_down",
      cooldownUntil: new Date(NOW.getTime() + 60000),
      cooldownSource: "estimated",
      cooldownReason: null,
      consecutiveFailures: 1,
      probeHeldUntil: null,
      capturedGeneration: null,
    }
    const store = createHealthStore()
    store.reconcile("a", { ...facts, breaker: row })
    const observation = store.captureAttempt("a", { ...facts, breaker: row })
    store.recordFailure(
      "a",
      { kind: "rate-limited", resetsAt: new Date(NOW.getTime() + 180000), message: "429" },
      NOW,
      undefined,
      observation,
    )
    const pending = store.stateOf("a").breaker
    const newer = { ...row, revision: 3, cooldownUntil: new Date(NOW.getTime() + 240000) }
    store.reconcile("a", { ...facts, breaker: newer })
    store.acknowledgeBreaker("a", pending, { ...row, revision: 2 })
    store.reconcile("a", { ...facts, breaker: row })
    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(newer.cooldownUntil)
    store.reconcile("a", { ...facts, lifecycleVersion: 1, healthRecoveryVersion: 1 })
    expect(store.stateOf("a").breaker.status).toBe("active")
    store.reconcile("a", { ...facts, breaker: newer })
    expect(store.stateOf("a").breaker.status).toBe("active")
  })

  test("pending local parking survives a newer nonterminal catalog until authorized recovery", () => {
    const facts = {
      lifecycleVersion: 0,
      healthRecoveryVersion: 0,
      authRecoveryVersion: 0,
      authMaterial: null,
      status: "active" as const,
    }
    for (const status of ["exhausted", "needs_reauth", "disabled"] as const) {
      const store = createHealthStore()
      store.reconcile("a", { ...facts, status })
      store.reconcile("a", { ...facts, status, authRecoveryVersion: 1 })
      store.recordSuccess("a")
      expect(store.stateOf("a").breaker.status).toBe(status)
    }
    const store = createHealthStore()
    const observation = store.captureAttempt("a", facts)
    store.recordFailure(
      "a",
      { kind: "credits-exhausted", message: "402" },
      NOW,
      undefined,
      observation,
    )
    store.reconcile("a", {
      ...facts,
      breaker: {
        accountId: "a",
        revision: 1,
        ...facts,
        credentialFingerprint: credentialFingerprint(null),
        status: "active",
        cooldownUntil: null,
        cooldownSource: "unknown",
        cooldownReason: null,
        consecutiveFailures: 0,
        probeHeldUntil: null,
        capturedGeneration: null,
      },
    })
    store.recordSuccess("a")
    expect(store.stateOf("a").breaker.status).toBe("exhausted")
    store.reconcile("a", { ...facts, lifecycleVersion: 1, healthRecoveryVersion: 1 })
    expect(store.stateOf("a").breaker.status).toBe("active")
  })

  test("durable breaker hydration fences old success and preserves pending local cooldown", () => {
    const facts = {
      lifecycleVersion: 0,
      healthRecoveryVersion: 0,
      authRecoveryVersion: 0,
      authMaterial: null,
      status: "active" as const,
    }
    const store = createHealthStore()
    const old = store.captureAttempt("a", facts)
    const cooldownUntil = new Date(NOW.getTime() + 60000)
    const row: AccountBreakerRow = {
      accountId: "a",
      revision: 1,
      ...facts,
      credentialFingerprint: "digest",
      status: "cooling_down",
      cooldownUntil,
      cooldownSource: "estimated",
      cooldownReason: null,
      consecutiveFailures: 1,
      probeHeldUntil: null,
      capturedGeneration: null,
    }
    store.reconcile("a", { ...facts, breaker: row })
    store.recordSuccess("a", old)
    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(cooldownUntil)
    const fresh = store.captureAttempt("a", { ...facts, breaker: row })
    const later = new Date(NOW.getTime() + 120000)
    store.recordFailure(
      "a",
      { kind: "rate-limited", resetsAt: later, message: "429" },
      NOW,
      undefined,
      fresh,
    )
    store.reconcile("a", { ...facts, breaker: row })
    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(later)
    const restart = createHealthStore()
    restart.reconcile("a", { ...facts, breaker: row })
    expect(restart.stateOf("a").breaker.cooldownUntil).toEqual(cooldownUntil)
    restart.reconcile("a", { ...facts, status: "exhausted", breaker: row })
    expect(restart.stateOf("a").breaker.status).toBe("exhausted")
  })

  // The flush acknowledges a revision the catalog only reads at its next refresh, 30 s later. Until
  // then every verdict was dropped as stale: 55 requests went to an account already answering `402`.
  test("a verdict still lands between a flush's acknowledgment and the next catalog refresh", () => {
    const facts = {
      lifecycleVersion: 0,
      healthRecoveryVersion: 0,
      authRecoveryVersion: 0,
      authMaterial: null,
      status: "active" as const,
    }
    const written: { breaker: BreakerState; observedRevision: number }[] = []
    const store = createHealthStore({
      jitter: () => 0,
      onBreaker: (_id, breaker, observation) => {
        written.push({ breaker, observedRevision: observation.breaker?.revision ?? 0 })
      },
    })
    const fail = (kind: "server-error" | "credits-exhausted") =>
      store.recordFailure("a", { kind, message: kind }, NOW, {}, store.captureAttempt("a", facts))
    const acknowledge = (revision: number) => {
      const breaker = written.at(-1)?.breaker
      if (breaker === undefined) throw new Error("nothing was published")
      store.acknowledgeBreaker("a", breaker, {
        accountId: "a",
        revision,
        ...facts,
        credentialFingerprint: credentialFingerprint(null),
        cooldownUntil: null,
        cooldownSource: "unknown",
        cooldownReason: null,
        consecutiveFailures: breaker.consecutiveFailures,
        probeHeldUntil: null,
        capturedGeneration: null,
      })
    }

    fail("server-error")
    acknowledge(1)
    store.recordSuccess("a", store.captureAttempt("a", facts))
    expect(store.stateOf("a").breaker.consecutiveFailures).toBe(0)
    // The write is fenced on the revision this store holds, not the one the catalog still shows.
    expect(written.at(-1)?.observedRevision).toBe(1)
    acknowledge(2)
    fail("credits-exhausted")
    expect(store.stateOf("a").breaker.status).toBe("exhausted")
  })

  test("a success on a healthy account changes nothing, so it writes nothing", () => {
    let writes = 0
    const store = createHealthStore({ onBreaker: () => void writes++ })
    const facts = {
      lifecycleVersion: 0,
      healthRecoveryVersion: 0,
      authRecoveryVersion: 0,
      authMaterial: null,
      status: "active" as const,
    }
    for (let i = 0; i < 3; i++) store.recordSuccess("a", store.captureAttempt("a", facts))
    expect(writes).toBe(0)
  })

  test("limiter-derived cooldown is announced for off-path persistence", () => {
    const changes: string[] = []
    const store = createHealthStore({
      onBreaker: (_id, breaker) => {
        changes.push(breaker.status)
      },
    })
    const facts = {
      lifecycleVersion: 0,
      healthRecoveryVersion: 0,
      authRecoveryVersion: 0,
      authMaterial: null,
      status: "active" as const,
    }
    const observation = store.captureAttempt("a", facts)
    store.applyRateLimit("a", signal({ limited: true, retryAfterSeconds: 60 }), NOW, observation)
    expect(changes).toEqual(["cooling_down"])
  })
  test("a fresh account is healthy and in no cooldown", () => {
    const store = createHealthStore()
    expect(store.stateOf("a").breaker.status).toBe("active")
  })

  test("a rate limit cools the account down until its reported reset", () => {
    const store = createHealthStore()
    const resetsAt = new Date(NOW.getTime() + 60_000)

    store.recordFailure(
      "a",
      { kind: "rate-limited", resetsAt, resetSource: "provider-reported", message: "429" },
      NOW,
    )

    const state = store.stateOf("a")
    expect(state.breaker.status).toBe("cooling_down")
    expect(state.breaker.cooldownUntil).toEqual(resetsAt)
    expect(state.breaker.cooldownSource).toBe("provider-reported")
  })

  test("out of credits is exhausted, with no reset — no timer can clear it", () => {
    const store = createHealthStore()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)

    const state = store.stateOf("a")
    expect(state.breaker.status).toBe("exhausted")
    expect(state.breaker.cooldownUntil).toBeUndefined()
  })

  test("an auth failure: reauth for OAuth, a labeled re-test cooldown for a key", () => {
    const store = createHealthStore()
    store.recordFailure("oauth", { kind: "auth", message: "401" }, NOW, { authKind: "oauth" })
    store.recordFailure("key", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })

    expect(store.stateOf("oauth").breaker.status).toBe("needs_reauth")
    expect(store.stateOf("key").breaker.status).toBe("cooling_down")
    expect(store.stateOf("key").breaker.cooldownReason).toBe("credential-rejected")
  })

  test("a reported limit on an otherwise fine response still cools the account down", () => {
    const store = createHealthStore()
    const resetsAt = new Date(NOW.getTime() + 30_000)

    store.applyRateLimit(
      "a",
      signal({ limited: true, resetsAt, resetSource: "provider-reported" }),
      NOW,
    )

    expect(store.stateOf("a").breaker.status).toBe("cooling_down")
  })

  test("a limited header never downgrades exhausted — a dead balance is not a cooldown", () => {
    const store = createHealthStore()
    // The common shape: a 402 whose response still carries `x-ratelimit-remaining-requests: 0`.
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)
    store.applyRateLimit(
      "a",
      signal({
        limited: true,
        resetsAt: new Date(NOW.getTime() + 60_000),
        resetSource: "provider-reported",
      }),
      NOW,
    )

    const state = store.stateOf("a")
    expect(state.breaker.status).toBe("exhausted")
    expect(state.breaker.cooldownUntil).toBeUndefined()
  })

  test("a limited header never downgrades needs_reauth, nor shortens a rejected key's cooldown", () => {
    // Jitter pinned: a rejected key's cooldown is jittered like every other step since #139's review.
    const store = createHealthStore({ jitter: () => 0 })
    store.recordFailure("oauth", { kind: "auth", message: "401" }, NOW, { authKind: "oauth" })
    store.recordFailure("key", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })

    const limited = signal({
      limited: true,
      retryAfterSeconds: 30,
      resetSource: "provider-reported",
    })
    store.applyRateLimit("oauth", limited, NOW)
    store.applyRateLimit("key", limited, NOW)

    expect(store.stateOf("oauth").breaker.status).toBe("needs_reauth")
    expect(store.stateOf("oauth").breaker.cooldownUntil).toBeUndefined()
    expect(store.stateOf("key").breaker.status).toBe("cooling_down")
    expect(store.stateOf("key").breaker.cooldownReason).toBe("credential-rejected")
    expect(store.stateOf("key").breaker.cooldownUntil).toEqual(new Date(NOW.getTime() + 900_000))
  })

  test("a concurrent 429 never demotes exhausted back to cooling_down", () => {
    // Two attempts in flight on the same account: one answers 402, the other 429 a moment later.
    // `foldRateLimit` already refused the header's version of this; the classified-failure path
    // had no such guard, so the late 429 rewrote "top this account up" as "retry at 14:32" and
    // put a dead balance back on the half-open probe's timer (non-negotiable 7).
    const store = createHealthStore()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)
    store.recordFailure("a", { kind: "rate-limited", retryAfterSeconds: 60, message: "429" }, NOW)

    const state = store.stateOf("a")
    expect(state.breaker.status).toBe("exhausted")
    expect(state.breaker.cooldownUntil).toBeUndefined()
  })

  test("a late failure of any kind leaves a terminal verdict standing — first verdict wins", () => {
    const store = createHealthStore({ failureThreshold: 1, jitter: () => 0 })
    store.recordFailure("a", { kind: "auth", message: "401" }, NOW, { authKind: "oauth" })
    store.recordFailure("a", { kind: "server-error", message: "500" }, NOW)
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)

    expect(store.stateOf("a").breaker.status).toBe("needs_reauth")
  })

  test("still records the reading of an exhausted account — refused, not discarded", () => {
    const store = createHealthStore()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)
    store.applyRateLimit(
      "a",
      signal({
        limited: true,
        windows: [
          {
            limiter: "requests",
            limit: 100,
            remaining: 0,
            utilization: 1,
            utilizationSource: "continuous",
            resetSource: "unknown",
          },
        ],
      }),
      NOW,
    )

    const state = store.stateOf("a")
    expect(state.limiterWindows[0]?.remaining).toBe(0)
    expect(state.lastSignalAt).toEqual(NOW)
    expect(state.breaker.status).toBe("exhausted")
  })

  test("a limited header still extends an account that is only cooling down", () => {
    const store = createHealthStore()
    const near = new Date(NOW.getTime() + 10_000)
    const far = new Date(NOW.getTime() + 90_000)

    store.recordFailure(
      "a",
      { kind: "rate-limited", resetsAt: near, resetSource: "provider-reported", message: "429" },
      NOW,
    )
    store.applyRateLimit(
      "a",
      signal({ limited: true, resetsAt: far, resetSource: "provider-reported" }),
      NOW,
    )

    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(far)
  })

  test("keeps the limiter windows the provider reported, under its own names", () => {
    const store = createHealthStore()
    store.applyRateLimit(
      "a",
      signal({
        windows: [
          {
            limiter: "input-tokens",
            limit: 100,
            remaining: 40,
            utilization: 0.6,
            utilizationSource: "continuous",
            resetSource: "unknown",
          },
        ],
      }),
      NOW,
    )

    expect(store.stateOf("a").limiterWindows[0]?.limiter).toBe("input-tokens")
    expect(store.stateOf("a").lastSignalAt).toEqual(NOW)
  })

  test("a success clears the streak and returns the account to active", () => {
    const store = createHealthStore()
    store.recordFailure("a", { kind: "server-error", message: "500" }, NOW)
    store.recordSuccess("a")

    expect(store.stateOf("a").breaker).toMatchObject({ status: "active", consecutiveFailures: 0 })
  })

  test("in-flight and recent tokens track what least-used ranks on", () => {
    const store = createHealthStore()
    store.beginAttempt("a")
    expect(store.stateOf("a").inFlight).toBe(1)

    store.endAttempt("a", 250)
    expect(store.stateOf("a")).toMatchObject({ inFlight: 0, recentTokens: 250 })
  })
})

/**
 * `breaker.ts` reads no configuration and no randomness of its own, so a store that supplies
 * neither runs the module defaults and returns every account tripped in the same second in the
 * same millisecond. These pin that the operator's numbers actually arrive.
 */
describe("the breaker's configured numbers reach it", () => {
  const cool = (store: ReturnType<typeof createHealthStore>, times: number): void => {
    for (let index = 0; index < times; index += 1) {
      store.recordFailure("a", { kind: "server-error", message: "500" }, NOW)
    }
  }

  test("the configured failure threshold decides when the breaker trips", () => {
    const store = createHealthStore({ failureThreshold: 5, jitter: () => 0 })

    cool(store, 4)
    expect(store.stateOf("a").breaker.status).toBe("active")

    cool(store, 1)
    expect(store.stateOf("a").breaker.status).toBe("cooling_down")
  })

  test("the configured backoff decides how long, and the ceiling caps it", () => {
    const store = createHealthStore({
      failureThreshold: 1,
      baseBackoffMs: 7_000,
      maxBackoffMs: 9_000,
      jitter: () => 0,
    })

    cool(store, 1)
    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(new Date(NOW.getTime() + 7_000))

    const retested = new Date(NOW.getTime() + 7_000)
    store.recordFailure("a", { kind: "server-error", message: "500" }, retested)
    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(new Date(retested.getTime() + 9_000))
  })

  test("a refusal and the limiter reading it carried are one step, not two", () => {
    const store = createHealthStore({ baseBackoffMs: 7_000, jitter: () => 0 })
    store.recordFailure("a", { kind: "rate-limited", message: "429" }, NOW)
    store.applyRateLimit("a", signal({ limited: true }), NOW)

    expect(store.stateOf("a").breaker).toMatchObject({
      consecutiveFailures: 1,
      cooldownUntil: new Date(NOW.getTime() + 7_000),
    })
  })

  test("a caller's authKind still wins — it is the only fact the store does not have", () => {
    const store = createHealthStore({ baseBackoffMs: 7_000, jitter: () => 0 })
    store.recordFailure("a", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })

    expect(store.stateOf("a").breaker.status).toBe("cooling_down")
    expect(store.stateOf("a").breaker.cooldownReason).toBe("credential-rejected")
  })

  test("jitter widens the estimated step, so accounts tripped together do not return together", () => {
    const wide = createHealthStore({ failureThreshold: 1, baseBackoffMs: 1_000, jitter: () => 1 })
    const none = createHealthStore({ failureThreshold: 1, baseBackoffMs: 1_000, jitter: () => 0 })
    cool(wide, 1)
    cool(none, 1)

    const widened = wide.stateOf("a").breaker.cooldownUntil?.getTime() ?? 0
    expect(widened).toBeGreaterThan(none.stateOf("a").breaker.cooldownUntil?.getTime() ?? 0)
  })

  test("jitter never moves a reset the provider actually reported", () => {
    const store = createHealthStore({ jitter: () => 1 })
    const resetsAt = new Date(NOW.getTime() + 60_000)
    store.recordFailure("a", { kind: "rate-limited", resetsAt, message: "429" }, NOW)

    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(resetsAt)
  })

  test("a header-only limit takes the same numbers — that call site used to pass none", () => {
    const store = createHealthStore({ baseBackoffMs: 7_000, jitter: () => 0 })
    // No reset reported anywhere in the signal, so the estimate is the configured backoff.
    store.applyRateLimit("a", signal({ limited: true }), NOW)

    expect(store.stateOf("a").breaker.cooldownUntil).toEqual(new Date(NOW.getTime() + 7_000))
  })
})

/**
 * "One request is allowed through as a probe" — the spec's words, and until this gate existed
 * nothing implemented them: a cooldown expiring made the account eligible to every waiting request
 * at once.
 */
describe("the half-open probe gate", () => {
  const cooling = (holdMs = 30_000): ReturnType<typeof createHealthStore> => {
    const store = createHealthStore({ probeHoldMs: holdMs, jitter: () => 0 })
    store.recordFailure(
      "a",
      { kind: "rate-limited", resetsAt: new Date(NOW.getTime() + 60_000), message: "429" },
      NOW,
    )
    return store
  }

  const recovered = new Date(NOW.getTime() + 60_000)

  test("the first request through takes the probe; the rest are refused", () => {
    const store = cooling()

    expect(store.admitProbe("a", recovered)).toEqual({ admitted: true, held: true, token: 1 })
    expect(store.admitProbe("a", recovered)).toEqual({ admitted: false, held: false })
    expect(store.admitProbe("a", recovered)).toEqual({ admitted: false, held: false })
  })

  test("the hold is visible to the pure filter, carrying its own expiry", () => {
    const store = cooling(15_000)
    store.admitProbe("a", recovered)

    const overlaid = buildSnapshot(catalog([account("a")]), store, recovered).accounts[0]
    expect(overlaid?.health.probeHeldUntil).toEqual(new Date(recovered.getTime() + 15_000))
  })

  test("releasing hands the gate to the next request", () => {
    const store = cooling()
    store.admitProbe("a", recovered)
    store.releaseProbe("a")

    expect(store.admitProbe("a", recovered).admitted).toBe(true)
    expect(store.stateOf("a").probeHeldUntil).not.toBeNull()
  })

  test("a probe that never reports expires — a lost probe cannot park an account", () => {
    const store = cooling(15_000)
    store.admitProbe("a", recovered)

    expect(store.admitProbe("a", new Date(recovered.getTime() + 14_999)).admitted).toBe(false)
    expect(store.admitProbe("a", new Date(recovered.getTime() + 15_000)).admitted).toBe(true)
  })

  test("probeHoldUntil names the held probe's own expiry, never a moment from now", () => {
    const store = cooling(15_000)
    store.admitProbe("a", recovered)
    const later = new Date(recovered.getTime() + 5_000)

    expect(store.probeHoldUntil("a", later)).toEqual(new Date(recovered.getTime() + 15_000))
  })

  test("with no live hold, probeHoldUntil is a whole fresh hold from now", () => {
    const store = cooling(15_000)

    expect(store.probeHoldUntil("a", recovered)).toEqual(new Date(recovered.getTime() + 15_000))
    store.admitProbe("a", recovered)
    const lapsed = new Date(recovered.getTime() + 20_000)
    expect(store.probeHoldUntil("a", lapsed)).toEqual(new Date(lapsed.getTime() + 15_000))
  })

  test("an account still cooling is refused: no probe is due yet", () => {
    expect(cooling().admitProbe("a", NOW)).toEqual({ admitted: false, held: false })
  })

  test("an account a human must fix is refused: no probe will change it", () => {
    const store = createHealthStore()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)

    expect(store.admitProbe("a", new Date(NOW.getTime() + 86_400_000)).admitted).toBe(false)
  })

  test("an account that recovered under us is admitted, and owes no release", () => {
    // Another request's probe already succeeded. Refusing here would drop a healthy account from a
    // chain for nothing, and releasing a hold it never took could free somebody else's.
    const store = cooling()
    store.recordSuccess("a")

    expect(store.admitProbe("a", recovered)).toEqual({ admitted: true, held: false })
  })

  test("per account, never global — many accounts of one provider is the normal case", () => {
    const store = cooling()
    store.recordFailure(
      "b",
      { kind: "rate-limited", resetsAt: new Date(NOW.getTime() + 60_000), message: "429" },
      NOW,
    )

    expect(store.admitProbe("a", recovered).admitted).toBe(true)
    expect(store.admitProbe("b", recovered).admitted).toBe(true)
  })

  test("Re-check now clears the hold with the marks — one recovery path, one gate", () => {
    // `services/accounts/recheck.ts` calls exactly this. A hold left behind would make the operator's
    // button wait out a probe nobody is running.
    const store = cooling()
    store.admitProbe("a", recovered)
    store.reset("a")

    expect(store.stateOf("a").probeHeldUntil).toBeNull()
  })

  const holding = (probeHeldUntil: Date | null, revision = 1): AccountBreakerRow => ({
    accountId: "a",
    revision,
    lifecycleVersion: 0,
    healthRecoveryVersion: 0,
    authRecoveryVersion: 0,
    credentialFingerprint: credentialFingerprint(null),
    status: "cooling_down",
    cooldownUntil: new Date(NOW.getTime() + 60_000),
    cooldownSource: "unknown",
    cooldownReason: null,
    consecutiveFailures: 1,
    probeHeldUntil,
    capturedGeneration: null,
  })

  const factsFor = {
    lifecycleVersion: 0,
    healthRecoveryVersion: 0,
    authRecoveryVersion: 0,
    authMaterial: null,
    status: "cooling_down" as const,
  }

  test("a hold another replica took refuses admission here, with no local admit", () => {
    // The whole point of the column: replica B never ran `admitProbe`, but a probe is already in
    // flight from replica A, so B must not start a second one.
    const store = createHealthStore({ probeHoldMs: 15_000, jitter: () => 0 })
    store.reconcile("a", { ...factsFor, breaker: holding(new Date(recovered.getTime() + 10_000)) })

    expect(store.admitProbe("a", recovered)).toEqual({ admitted: false, held: false })
  })

  test("a durable hold that has lapsed admits again", () => {
    const store = createHealthStore({ probeHoldMs: 15_000, jitter: () => 0 })
    store.reconcile("a", { ...factsFor, breaker: holding(new Date(recovered.getTime() + 10_000)) })
    const after = new Date(recovered.getTime() + 10_001)

    expect(store.admitProbe("a", after).admitted).toBe(true)
  })

  test("a release published by the holding replica clears the rejected replica's copy", () => {
    const store = createHealthStore({ probeHoldMs: 15_000, jitter: () => 0 })
    store.reconcile("a", { ...factsFor, breaker: holding(new Date(recovered.getTime() + 10_000)) })
    store.reconcile("a", {
      ...factsFor,
      breaker: holding(null, 2),
    })

    expect(store.admitProbe("a", recovered).admitted).toBe(true)
  })

  test("a hold released here does not come back from a row read before the release was stored", () => {
    const store = createHealthStore({ probeHoldMs: 15_000, jitter: () => 0 })
    store.reconcile("a", { ...factsFor, breaker: holding(null) })
    const admission = store.admitProbe("a", recovered)
    if (!admission.held) throw new Error("fixture took no hold")
    const stored = holding(new Date(recovered.getTime() + 15_000))
    store.reconcile("a", { ...factsFor, breaker: stored })
    store.releaseProbe("a", admission.token)

    // The recovery outcome commits first and the catalog re-reads, still showing the old hold.
    store.reconcile("a", { ...factsFor, recoveryGeneration: "next", breaker: stored })
    expect(store.stateOf("a").probeHeldUntil).toBeNull()

    // Any other deadline is another replica's own probe, and is honoured.
    const theirs = new Date(recovered.getTime() + 16_000)
    store.reconcile("a", { ...factsFor, recoveryGeneration: "next", breaker: holding(theirs) })
    expect(store.stateOf("a").probeHeldUntil).toEqual(theirs)
    expect(store.admitProbe("a", recovered)).toEqual({ admitted: false, held: false })
  })

  test("a probe in flight here is not clobbered by a snapshot that predates it", () => {
    // The local hold is newer than the row another replica last wrote; adopting the older row would
    // hand the gate to a second request mid-probe.
    const store = createHealthStore({ probeHoldMs: 15_000, jitter: () => 0 })
    store.reconcile("a", { ...factsFor, breaker: holding(null) })
    expect(store.admitProbe("a", recovered)).toEqual({ admitted: true, held: true, token: 1 })
    store.reconcile("a", { ...factsFor, breaker: holding(null, 2) })

    expect(store.admitProbe("a", recovered)).toEqual({ admitted: false, held: false })
  })

  test("taking a hold publishes it; releasing publishes the release of that hold", () => {
    const published: [Date | null, readonly Date[] | undefined][] = []
    const store = createHealthStore({
      probeHoldMs: 15_000,
      jitter: () => 0,
      onProbeHold: (_id, heldUntil, _facts, released) => published.push([heldUntil, released]),
    })
    store.reconcile("a", { ...factsFor, breaker: holding(null) })
    store.admitProbe("a", recovered)
    store.releaseProbe("a")

    const held = new Date(recovered.getTime() + 15_000)
    expect(published).toEqual([
      [held, undefined],
      [null, [held]],
    ])
  })

  test("a release leaves a later hold another replica took while this probe was in flight", () => {
    const published: [Date | null, readonly Date[] | undefined][] = []
    const store = createHealthStore({
      probeHoldMs: 15_000,
      jitter: () => 0,
      onProbeHold: (_id, heldUntil, _facts, released) => published.push([heldUntil, released]),
    })
    store.reconcile("a", { ...factsFor, breaker: holding(null) })
    const mine = store.admitProbe("a", recovered)
    // The other replica had not read this hold yet, so it admitted its own probe two seconds later.
    const theirs = new Date(recovered.getTime() + 17_000)
    store.reconcile("a", { ...factsFor, breaker: holding(theirs) })
    store.releaseProbe("a", mine.token)

    expect(store.stateOf("a").probeHeldUntil).toEqual(theirs)
    expect(published.at(-1)).toEqual([null, [new Date(recovered.getTime() + 15_000)]])
  })

  test("another replica's release does not end the probe in flight here", () => {
    const store = createHealthStore({ probeHoldMs: 15_000, jitter: () => 0 })
    store.reconcile("a", { ...factsFor, breaker: holding(null) })
    store.admitProbe("a", recovered)
    store.reconcile("a", {
      ...factsFor,
      breaker: holding(new Date(recovered.getTime() + 17_000)),
    })
    store.reconcile("a", { ...factsFor, breaker: holding(null) })

    expect(store.stateOf("a").probeHeldUntil).toEqual(new Date(recovered.getTime() + 15_000))
  })

  test("a release names every hold taken here that has not lapsed, so a lost one is made good", () => {
    // The writer keeps one entry per account: the second hold, taken and dropped before its flush,
    // overwrites the first one's release while Postgres still stores that first hold.
    const published: [Date | null, readonly Date[] | undefined][] = []
    const store = createHealthStore({
      probeHoldMs: 15_000,
      jitter: () => 0,
      onProbeHold: (_id, heldUntil, _facts, released) => published.push([heldUntil, released]),
    })
    const at = (ms: number) => new Date(recovered.getTime() + ms)
    store.reconcile("a", { ...factsFor, breaker: holding(null) })
    store.releaseProbe("a", store.admitProbe("a", recovered).token)
    store.releaseProbe("a", store.admitProbe("a", at(200)).token)
    expect(published.at(-1)).toEqual([null, [at(15_000), at(15_200)]])

    store.reconcile("a", { ...factsFor, breaker: holding(at(15_000)) })
    expect(store.stateOf("a").probeHeldUntil).toBeNull()

    store.releaseProbe("a", store.admitProbe("a", at(15_100)).token)
    expect(published.at(-1)).toEqual([null, [at(15_200), at(30_100)]])
  })
})

/**
 * Where every quota-driven surface gets its data. Nothing wrote `quotaWindows` before this: the
 * filter's `quota-window-spent` could not fire, `quota-aware` ranked on nothing, and the console
 * rendered empty gauges on accounts the provider had already cut off.
 */
describe("quota windows", () => {
  const window = (overrides: Partial<QuotaWindowState> = {}): QuotaWindowState => ({
    window: "five_hour",
    utilization: 1,
    utilizationSource: "threshold-triggered",
    resetsAt: new Date(NOW.getTime() + 3_600_000),
    resetSource: "provider-reported",
    lastCheckedAt: NOW,
    ...overrides,
  })

  test("folds the named windows a signal carried into account state", () => {
    const store = createHealthStore()
    store.applyRateLimit("a", signal({ quotaWindows: [window()] }), NOW)

    expect(store.stateOf("a").quotaWindows).toEqual([window()])
  })

  test("a reading replaces the kinds it names and leaves the ones it does not standing", () => {
    // A turn that reported `five_hour` said nothing about `seven_day`. Treating that silence as a
    // refill would hand routing an account it believes is free while a seven-day window blocks it.
    const store = createHealthStore()
    store.applyRateLimit(
      "a",
      signal({ quotaWindows: [window(), window({ window: "seven_day", utilization: 0.5 })] }),
      NOW,
    )
    const later = new Date(NOW.getTime() + 1)
    store.applyRateLimit(
      "a",
      signal({ quotaWindows: [window({ utilization: 0.2, lastCheckedAt: later })] }),
      later,
    )

    expect(store.stateOf("a").quotaWindows).toEqual([
      window({ utilization: 0.2, lastCheckedAt: later }),
      window({ window: "seven_day", utilization: 0.5 }),
    ])
  })

  test("a signal with no named windows leaves the ones already held alone", () => {
    // Every HTTP driver, every response: limiter names have no `QuotaWindowKind` equivalent, so
    // they say nothing about named windows rather than claiming there are none.
    const store = createHealthStore()
    store.applyRateLimit("a", signal({ quotaWindows: [window()] }), NOW)
    store.applyRateLimit("a", signal({ windows: [] }), NOW)

    expect(store.stateOf("a").quotaWindows).toEqual([window()])
  })

  test("the reading is kept even when a terminal verdict refuses the transition", () => {
    const store = createHealthStore()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)
    store.applyRateLimit("a", signal({ limited: true, quotaWindows: [window()] }), NOW)

    expect(store.stateOf("a").quotaWindows).toEqual([window()])
    expect(store.stateOf("a").breaker.status).toBe("exhausted")
  })

  test("every fold reaches the durable writer, with the whole reading", () => {
    const seen: { accountId: string; windows: readonly QuotaWindowState[] }[] = []
    const store = createHealthStore({
      onQuotaWindows: (accountId, windows) => seen.push({ accountId, windows }),
    })

    store.applyRateLimit("a", signal({ quotaWindows: [window()] }), NOW)
    store.applyRateLimit("a", signal({ quotaWindows: [window({ window: "seven_day" })] }), NOW)

    expect(seen).toHaveLength(2)
    expect(seen[0]?.accountId).toBe("a")
    expect(seen[1]?.windows).toEqual([window(), window({ window: "seven_day" })])
  })

  test("a signal with nothing named never wakes the writer", () => {
    let calls = 0
    const store = createHealthStore({ onQuotaWindows: () => (calls += 1) })
    store.applyRateLimit("a", signal({ limited: true }), NOW)

    expect(calls).toBe(0)
  })

  test("Re-check now drops the windows and says so, so the SDK's own copy goes with them", () => {
    // Without the second half, the operator dismisses a spent window and the next
    // `rate_limit_event` re-publishes it from the store's own bucket.
    const forgotten: string[] = []
    const store = createHealthStore({ onReset: (accountId) => forgotten.push(accountId) })
    store.applyRateLimit("a", signal({ quotaWindows: [window()] }), NOW)
    store.reset("a")

    expect(store.stateOf("a").quotaWindows).toEqual([])
    expect(forgotten).toEqual(["a"])
  })

  test("live readings overlay the stored ones, per kind", () => {
    const stored = window({ utilization: 0.1, lastCheckedAt: new Date(NOW.getTime() - 3_600_000) })
    const seven = window({ window: "seven_day", utilization: 0.4 })
    const store = createHealthStore()
    store.applyRateLimit("a", signal({ quotaWindows: [window({ utilization: 0.9 })] }), NOW)

    const overlaid = overlayHealth(
      account("a", { snapshot: { quotaWindows: [stored, seven] } }).snapshot,
      store.stateOf("a"),
    )

    expect(overlaid.quotaWindows).toEqual([window({ utilization: 0.9 }), seven])
  })

  test("a stored row that is newer wins — the quota floor's clear is not re-asserted", () => {
    // The floor retires a window whose own reset has passed, writing `none` / `unknown` with a
    // fresh `lastCheckedAt`. This replica may still hold the spent reading it observed hours ago;
    // overlaying that back would show a 100% gauge on a window that has since refilled.
    const store = createHealthStore()
    const stale = new Date(NOW.getTime() - 7_200_000)
    store.applyRateLimit(
      "a",
      signal({ quotaWindows: [window({ lastCheckedAt: stale, resetsAt: stale })] }),
      stale,
    )
    const cleared = window({
      utilization: undefined,
      utilizationSource: "none",
      resetsAt: undefined,
      resetSource: "unknown",
      lastCheckedAt: NOW,
    })

    const overlaid = overlayHealth(
      account("a", { snapshot: { quotaWindows: [cleared] } }).snapshot,
      store.stateOf("a"),
    )

    expect(overlaid.quotaWindows).toEqual([cleared])
  })

  test("an account nobody has observed keeps the hydrated rows and absent stays absent", () => {
    const fresh = createHealthStore().stateOf("a")
    const stored = window({ utilization: 0.3 })

    expect(
      overlayHealth(account("a", { snapshot: { quotaWindows: [stored] } }).snapshot, fresh),
    ).toMatchObject({ quotaWindows: [stored] })
    expect(overlayHealth(account("a").snapshot, fresh).quotaWindows).toBeUndefined()
  })

  test("limiter readings reach selection under the provider's own names, for ranking", () => {
    // `requests` and `input-tokens` have no `QuotaWindowKind`, so they never become quota windows —
    // but they are the router's only *continuous* reading, and `quota-aware` ranks on nothing else.
    const store = createHealthStore()
    store.applyRateLimit(
      "a",
      signal({
        windows: [
          {
            limiter: "input-tokens",
            limit: 100,
            remaining: 25,
            utilization: 0.75,
            utilizationSource: "continuous",
            resetSource: "unknown",
          },
        ],
      }),
      NOW,
    )

    const overlaid = overlayHealth(account("a").snapshot, store.stateOf("a"))
    expect(overlaid.limiterWindows).toEqual([
      { limiter: "input-tokens", utilization: 0.75, utilizationSource: "continuous" },
    ])
    expect(overlaid.quotaWindows).toBeUndefined()
  })
})

/**
 * The other half of durable health: a standing block has to leave this process to be worth
 * anything, and the announcement is the only seam it can leave through.
 */
describe("standing blocks are announced", () => {
  function blocks() {
    const seen: { accountId: string; status: AccountStatus }[] = []
    return {
      seen,
      store: createHealthStore({
        onBlocked: (accountId, status) => seen.push({ accountId, status }),
      }),
    }
  }

  test("out of credits is announced, because only a human ends it", () => {
    const { store, seen } = blocks()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)

    expect(seen).toEqual([{ accountId: "a", status: "exhausted" }])
  })

  test("an oauth auth failure is announced as needs_reauth", () => {
    const { store, seen } = blocks()
    store.recordFailure("a", { kind: "auth", message: "401" }, NOW, { authKind: "oauth" })

    expect(seen).toEqual([{ accountId: "a", status: "needs_reauth" }])
  })

  test("an api-key failure forms no block to announce — it is a re-tested cooldown", () => {
    // Before 2026-10-02 this was announced as `disabled` and dropped by `status-writer.ts`. It no
    // longer forms a block at all, so there is nothing to announce and nothing to drop.
    const { store, seen } = blocks()
    store.recordFailure("a", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })

    expect(store.stateOf("a").breaker.status).toBe("cooling_down")
    expect(seen).toEqual([])
  })

  test("a cooldown is not announced — a clock ends it, so nobody needs telling", () => {
    const { store, seen } = blocks()
    store.recordFailure("a", { kind: "rate-limited", retryAfterSeconds: 30, message: "429" }, NOW)
    store.applyRateLimit("a", signal({ limited: true, retryAfterSeconds: 30 }), NOW)

    expect(store.stateOf("a").breaker.status).toBe("cooling_down")
    expect(seen).toEqual([])
  })

  test("a failure below the trip threshold announces nothing", () => {
    const { store, seen } = blocks()
    store.recordFailure("a", { kind: "server-error", message: "500" }, NOW)

    expect(seen).toEqual([])
  })

  test("once per transition, not once per failure", () => {
    // Fifty concurrent requests all seeing the same 402 are one verdict, and one log line.
    const { store, seen } = blocks()
    for (let index = 0; index < 50; index += 1) {
      store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)
    }

    expect(seen).toHaveLength(1)
  })

  test("re-announced after a recovery, because the row was cleared with the marks", () => {
    const { store, seen } = blocks()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)
    store.reset("a")
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)

    expect(seen).toHaveLength(2)
  })
})

describe("snapshot", () => {
  test("overlays live breaker state onto the account's routing view", () => {
    const store = createHealthStore()
    store.recordFailure("a", { kind: "credits-exhausted", message: "402" }, NOW)

    const snapshot = buildSnapshot(catalog([account("a")]), store, NOW)

    expect(snapshot.accounts[0]?.status).toBe("exhausted")
  })

  test("never promotes an account the operator disabled", () => {
    const disabled = account("a", { snapshot: { status: "disabled" } })
    const overlaid = overlayHealth(disabled.snapshot, createHealthStore().stateOf("a"))
    expect(overlaid.status).toBe("disabled")
  })
})

describe("a rejected API key", () => {
  const COOLDOWN = 900_000
  const after = (ms: number): Date => new Date(NOW.getTime() + ms)
  const reject = (store: ReturnType<typeof createHealthStore>): void =>
    store.recordFailure("key", { kind: "auth", status: 403, message: "403" }, NOW, {
      authKind: "api-key",
    })

  test("is not announced as a standing block: there is nothing for the row to store", () => {
    const blocked: [string, AccountStatus][] = []
    const store = createHealthStore({
      authFailureCooldownMs: COOLDOWN,
      onBlocked: (id, status) => void blocked.push([id, status]),
    })

    reject(store)

    expect(blocked).toEqual([])
    expect(store.stateOf("key").breaker.status).toBe("cooling_down")
  })

  test("takes the configured cooldown, then admits one probe on its own — no button", () => {
    const store = createHealthStore({ authFailureCooldownMs: COOLDOWN, jitter: () => 0 })
    reject(store)

    expect(store.stateOf("key").breaker.cooldownUntil).toEqual(after(COOLDOWN))
    expect(store.admitProbe("key", after(COOLDOWN - 1))).toEqual({ admitted: false, held: false })
    expect(store.admitProbe("key", after(COOLDOWN))).toEqual({
      admitted: true,
      held: true,
      token: 1,
    })
  })

  /**
   * Review of #139, round 2, as it was reproduced: five api-key `401`s at one instant, jitter 0,
   * left the store at `consecutiveFailures: 5` and a 240-minute cooldown on the key's first
   * incident. The chain records every attempt at its own start, so each in-flight sibling arrives
   * here inside the cooldown the first one set.
   */
  test("five refusals landing together are one incident: fifteen minutes, counted once", () => {
    const store = createHealthStore({ jitter: () => 0 })
    for (let index = 0; index < 5; index += 1) reject(store)

    const first = store.stateOf("key").breaker
    expect(first.cooldownUntil).toEqual(after(COOLDOWN))
    expect(first.consecutiveFailures).toBe(1)
    expect(first.cooldownReason).toBe("credential-rejected")

    // The probe, once that cooldown has passed, is the re-test — and a refused one doubles.
    store.recordFailure("key", { kind: "auth", status: 401, message: "401" }, after(COOLDOWN), {
      authKind: "api-key",
    })
    const second = store.stateOf("key").breaker
    expect(second.cooldownUntil).toEqual(after(COOLDOWN + 2 * COOLDOWN))
    expect(second.consecutiveFailures).toBe(2)
  })

  /**
   * Review of #139, round 3: the same incident, with siblings that were not refused. Recorded in the
   * chain's own order — each response's verdict, then the reading that rode it — a `500` and a
   * short-reset `429` in flight with the `401` each moved the count, and the refused probe that
   * followed waited 60 minutes instead of 30.
   */
  test("siblings of other kinds landing with the refusal are the same incident", () => {
    const store = createHealthStore({ jitter: () => 0 })
    const key = { authKind: "api-key" } as const

    reject(store)
    store.applyRateLimit("key", null, NOW)
    store.recordFailure("key", { kind: "server-error", status: 500, message: "500" }, NOW, key)
    store.applyRateLimit("key", null, NOW)
    store.recordFailure(
      "key",
      { kind: "rate-limited", status: 429, retryAfterSeconds: 60, message: "429" },
      NOW,
      key,
    )
    store.applyRateLimit(
      "key",
      signal({ limited: true, retryAfterSeconds: 60, resetSource: "provider-reported" }),
      NOW,
    )

    const first = store.stateOf("key").breaker
    expect(first.cooldownUntil).toEqual(after(COOLDOWN))
    expect(first.consecutiveFailures).toBe(1)
    expect(first.cooldownReason).toBe("credential-rejected")

    store.recordFailure("key", { kind: "auth", status: 401, message: "401" }, after(COOLDOWN), key)
    const second = store.stateOf("key").breaker
    expect(second.cooldownUntil).toEqual(after(COOLDOWN + 2 * COOLDOWN))
    expect(second.consecutiveFailures).toBe(2)
  })

  test("a probe that succeeds brings it back", () => {
    const store = createHealthStore({ authFailureCooldownMs: COOLDOWN })
    reject(store)
    store.recordSuccess("key")
    expect(store.stateOf("key").breaker.status).toBe("active")
  })

  test("is never shown as `disabled` while the operator's row says active", () => {
    const store = createHealthStore({ authFailureCooldownMs: COOLDOWN, jitter: () => 0 })
    reject(store)

    const overlaid = overlayHealth(account("key").snapshot, store.stateOf("key"))

    expect(overlaid.status).toBe("cooling_down")
    expect(overlaid.status).not.toBe("disabled")
    expect(overlaid.health.cooldownReason).toBe("credential-rejected")
    expect(overlaid.health.cooldownUntil).toEqual(after(COOLDOWN))
  })

  test("the operator's own `disabled` still wins over it", () => {
    const store = createHealthStore({ authFailureCooldownMs: COOLDOWN })
    reject(store)
    const disabled = account("key", { snapshot: { status: "disabled" } })
    expect(overlayHealth(disabled.snapshot, store.stateOf("key")).status).toBe("disabled")
  })
})

/**
 * Review of #139: `recordFailure` labels a rejected key, then `applyRateLimit` folds the limiter
 * reading that rode the *same* response through the breaker's `trip`. When that reading's reset was
 * longer than the auth cooldown, `trip` built a fresh, ordinary cooldown and the label was gone — a
 * refused key reported as a spent window. A reading says when a limiter refills; it never says
 * whether a key works.
 */
describe("a limiter reading riding a rejected key's response", () => {
  const COOLDOWN = 900_000
  const HOUR = 3_600_000
  const after = (ms: number): Date => new Date(NOW.getTime() + ms)
  const store = () => createHealthStore({ authFailureCooldownMs: COOLDOWN, jitter: () => 0 })
  const reject = (s: ReturnType<typeof createHealthStore>, now: Date): void =>
    s.recordFailure("key", { kind: "auth", status: 401, message: "401" }, now, {
      authKind: "api-key",
    })
  const longReading = (resetsAt: Date) =>
    signal({ limited: true, resetsAt, resetSource: "provider-reported" })

  test("keeps the label when its reset is longer than the auth cooldown", () => {
    const s = store()
    reject(s, NOW)
    s.applyRateLimit("key", longReading(after(HOUR)), NOW)

    const breaker = s.stateOf("key").breaker
    expect(breaker.status).toBe("cooling_down")
    expect(breaker.cooldownUntil).toEqual(after(HOUR))
    expect(breaker.cooldownReason).toBe("credential-rejected")
  })

  test("is not a second rejection: the streak counts responses, not readings", () => {
    const s = store()
    reject(s, NOW)
    s.applyRateLimit("key", longReading(after(HOUR)), NOW)
    expect(s.stateOf("key").breaker.consecutiveFailures).toBe(1)

    // The probe after it is refused again: the second step (2 x 15 min), not the third.
    reject(s, after(HOUR))
    expect(s.stateOf("key").breaker.cooldownUntil).toEqual(after(HOUR + 2 * COOLDOWN))
  })

  /**
   * Review of #139, round 3. A reading lengthens the refusal's cooldown only to a reset the provider
   * named. One that names none used to fall through to the breaker's own backoff step, which could
   * outlast what was left of the cooldown — the router's arithmetic holding a refused key out.
   */
  test("a reading that names no reset moves nothing: not the instant, the count or the label", () => {
    const s = createHealthStore({ authFailureCooldownMs: 1_000, jitter: () => 0 })
    reject(s, NOW)
    const refused = s.stateOf("key").breaker
    expect(refused.cooldownUntil).toEqual(after(1_000))

    s.applyRateLimit("key", signal({ limited: true }), NOW)

    expect(s.stateOf("key").breaker).toEqual(refused)
  })

  test("a probe answered 429 proved the key works: its own reading does not bring the label back", () => {
    const s = store()
    reject(s, NOW)
    s.recordFailure(
      "key",
      { kind: "rate-limited", retryAfterSeconds: 60, message: "429" },
      after(COOLDOWN),
    )
    s.applyRateLimit("key", longReading(after(COOLDOWN + HOUR)), after(COOLDOWN))

    const breaker = s.stateOf("key").breaker
    expect(breaker.status).toBe("cooling_down")
    expect(breaker.cooldownReason).toBeUndefined()
  })
})

describe("recent tokens decay over the configured window (02.10)", () => {
  test("tokens recorded at t0 are gone at t0 + 2 windows, and half-counted in between", () => {
    let now = 0
    const health = createHealthStore({ tokenWindowMs: 1_000, elapsed: () => now })
    health.beginAttempt("a")
    health.endAttempt("a", 100)
    expect(health.stateOf("a").recentTokens).toBe(100)
    now = 1_500
    health.beginAttempt("a")
    health.endAttempt("a", 10)
    // The first bucket rolled to `previous`; both still count.
    expect(health.stateOf("a").recentTokens).toBe(110)
    now = 3_000
    expect(health.stateOf("a").recentTokens).toBe(0)
  })

  test("without a window the counter is the since-boot total, as before", () => {
    const health = createHealthStore()
    health.endAttempt("a", 5)
    health.endAttempt("a", 5)
    expect(health.stateOf("a").recentTokens).toBe(10)
  })
})
