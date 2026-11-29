import { describe, expect, test } from "bun:test"
import { createHealthStore } from "../../../src/services/dataplane"
import { learnedPace, PACE_WINDOW_MS, paceServed } from "../../../src/services/dataplane/model-pace"
import type { AttemptFailure, ModelRefusal } from "../../../src/services/routing"

/**
 * A free tier limits one model per minute and answers `429`, with no `Retry-After`, once the minute
 * is spent (prod 2026-11-28: one free key, 36% of `/v1/messages` answered `429`; one task drew 625 of
 * them on one pinned model). The backoff hold alone fires again the moment it lapses. A `429` after
 * `n` successes in the minute teaches a pace of `n`; the pair is held until the minute has room
 * instead of firing into the next `429`.
 */

const MODEL = "vendor/some-free-model"
const T0 = new Date("2026-11-28T03:00:00.000Z")
const THROTTLE: AttemptFailure = { kind: "rate-limited", status: 429, message: "vendor:http-429" }
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1_000)

function store(modelThrottleMaxHoldMs?: number) {
  return createHealthStore({
    jitter: () => 0,
    baseBackoffMs: 1_000,
    maxBackoffMs: 300_000,
    ...(modelThrottleMaxHoldMs === undefined ? {} : { modelThrottleMaxHoldMs }),
  })
}

function hold(health: ReturnType<typeof store>) {
  return health.stateOf("a").refusedModels?.get(MODEL)
}

/** A 429, four successes, then a 429: the vendor took four in the minute. */
function learnFour(health: ReturnType<typeof store>) {
  health.throttleModel("a", MODEL, THROTTLE, at(0))
  for (const second of [2, 4, 6, 8]) health.modelServed("a", MODEL, at(second))
  health.throttleModel("a", MODEL, THROTTLE, at(10))
}

describe("a model's requests-per-minute, learned from its 429s, failure case first", () => {
  test("a 429 after four successes in the minute paces the pair to four", () => {
    const health = store()
    learnFour(health)
    expect(hold(health)?.pace).toBe(4)
  })

  test("a full minute holds the pair until its oldest success leaves the window", () => {
    const health = store()
    learnFour(health)
    // 4, 6, 8 and 12 fill the minute's pace of four: nothing more until 4 s leaves it.
    health.modelServed("a", MODEL, at(12))
    const held = hold(health)
    expect(held?.until).toEqual(at(4 + 60))
    expect(held?.resetSource).toBe("estimated")
  })

  test("the pace hold never outgrows the request wait budget", () => {
    const health = store(30_000)
    learnFour(health)
    health.modelServed("a", MODEL, at(12))
    expect(hold(health)?.until).toEqual(at(12 + 30))
  })

  test("a 429 on an idle minute teaches nothing: a soft throttle is not a zero pace", () => {
    const health = store()
    health.throttleModel("a", MODEL, THROTTLE, at(0))
    health.throttleModel("a", MODEL, THROTTLE, at(10))
    expect(hold(health)?.pace).toBeUndefined()
  })

  test("a run of successes that steps the hold down lifts the pace one", () => {
    const health = store()
    learnFour(health)
    // Three successes in a row step the strike down, and the pace with it.
    for (const second of [70, 71, 72]) health.modelServed("a", MODEL, at(second))
    expect(hold(health)?.pace).toBe(5)
  })

  test("the pace is forgotten with the strikes, so the entry stays bounded", () => {
    const health = store()
    learnFour(health)
    // The second hold lapsed at 12 s; a whole max-backoff span later nothing is remembered.
    health.throttleModel("a", MODEL, THROTTLE, at(12 + 300 + 1))
    expect(hold(health)?.pace).toBeUndefined()
    expect(hold(health)?.strikes).toBe(1)
  })
})

describe("the pace math, pure", () => {
  const prior = (fields: Partial<ModelRefusal>): ModelRefusal => ({
    until: T0,
    reason: "rate-limited",
    ...fields,
  })
  const ms = (seconds: number) => at(seconds).getTime()

  test("a learned pace never rises on a 429", () => {
    const servedAt = [ms(1), ms(2), ms(3), ms(4), ms(5), ms(6)]
    expect(learnedPace(prior({ pace: 4, servedAt }), ms(7))).toBe(4)
    expect(learnedPace(prior({ pace: 8, servedAt }), ms(7))).toBe(6)
  })

  test("successes older than the minute do not count", () => {
    expect(learnedPace(prior({ servedAt: [ms(0), ms(30)] }), ms(0) + PACE_WINDOW_MS)).toBe(1)
  })

  test("servedAt keeps at most the pace's newest successes", () => {
    const servedAt = [ms(1), ms(2), ms(3)]
    const { fields } = paceServed(prior({ pace: 2, servedAt }), ms(4), false, undefined)
    expect(fields.servedAt).toEqual([ms(3), ms(4)])
  })
})

describe("a served reply whose model limiter reads spent", () => {
  test("holds the model to the refill the vendor named, with no strike", () => {
    const health = store()
    health.modelDepleted("a", MODEL, { limited: true, retryAfterSeconds: 20 }, at(0))
    expect(hold(health)?.until).toEqual(at(20))
    expect(hold(health)?.strikes).toBe(0)
    expect(hold(health)?.resetSource).toBe("provider-reported")
  })

  test("names no reset: the router invents none", () => {
    const health = store()
    health.modelDepleted("a", MODEL, { limited: true }, at(0))
    expect(hold(health)).toBeUndefined()
  })

  test("never shortens a standing hold", () => {
    const health = store()
    for (const second of [0, 1.5, 4]) health.throttleModel("a", MODEL, THROTTLE, at(second))
    expect(hold(health)?.until).toEqual(at(8))
    health.modelDepleted("a", MODEL, { limited: true, retryAfterSeconds: 2 }, at(4))
    expect(hold(health)?.until).toEqual(at(8))
    expect(hold(health)?.strikes).toBe(3)
  })
})
