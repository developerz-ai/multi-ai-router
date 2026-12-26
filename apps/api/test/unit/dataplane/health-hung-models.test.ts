import { describe, expect, test } from "bun:test"
import { createHealthStore } from "../../../src/services/dataplane"
import { admitAttempt } from "../../../src/services/dataplane/probe"
import { candidate, account as routingAccount } from "../routing/fixtures"

/** The store's half of `routing/hung-model.ts`: which attempt owns the one probe, and who frees it. */

const MODEL = "vendor/hung"
const T0 = new Date("2026-12-26T04:00:00.000Z")
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)

function held() {
  const health = createHealthStore({ jitter: () => 0 })
  for (let i = 0; i < 3; i += 1) health.modelUnanswered("a", MODEL, "deadline", T0)
  return health
}
const entry = (health: ReturnType<typeof held>) => health.stateOf("a").hungModels?.get(MODEL)

describe("the hold", () => {
  test("only the strike that starts one says so, and the account's breaker is never touched", () => {
    const health = createHealthStore({ jitter: () => 0 })
    const strike = () => health.modelUnanswered("a", MODEL, { waitedMs: 120_000 }, T0)
    expect(strike()).toEqual({ strikes: 1 })
    expect(strike()).toEqual({ strikes: 2 })
    expect(strike()).toEqual({ strikes: 3, heldUntil: at(2) })
    expect(strike()).toEqual({ strikes: 3 })
    expect(health.modelUnanswered("a", MODEL, { waitedMs: 1_000 }, T0)).toBeNull()
    expect(health.stateOf("a").breaker).toMatchObject({ status: "active", consecutiveFailures: 0 })
  })

  test("a throttle on the same model is kept beside it, not over it", () => {
    const health = held()
    health.throttleModel("a", MODEL, { kind: "rate-limited", status: 429, message: "x" }, T0)
    expect(entry(health)?.strikes).toBe(3)
    health.modelServed("a", MODEL, at(1))
    expect(entry(health)?.strikes).toBe(3)
    health.modelAnswered("a", MODEL)
    expect(entry(health)).toBeUndefined()
    expect(health.stateOf("a").refusedModels?.has(MODEL)).toBe(true)
  })

  test("an answer with nothing held writes nothing: the snapshot memo keeps its view", () => {
    const health = createHealthStore()
    health.beginAttempt("a")
    const before = health.stateOf("a")
    health.modelAnswered("a", MODEL)
    expect(health.stateOf("a")).toBe(before)
  })
})

describe("the probe", () => {
  test("one at a time, and only its owner gives the turn back", () => {
    const health = held()
    expect(health.admitHungModel("a", MODEL, at(1)).admitted).toBe(false)
    const first = health.admitHungModel("a", MODEL, at(2))
    expect(first.admitted).toBe(true)
    const second = health.admitHungModel("a", MODEL, at(2))
    expect(second.admitted).toBe(false)
    second.release()
    expect(health.admitHungModel("a", MODEL, at(2)).admitted).toBe(false)
    first.release()
    const third = health.admitHungModel("a", MODEL, at(2))
    expect(third.admitted).toBe(true)
    // The first turn is spent: releasing it again must not free the third's.
    first.release()
    expect(health.admitHungModel("a", MODEL, at(2)).admitted).toBe(false)
  })

  test("a release after the verdict leaves the new hold standing", () => {
    const health = held()
    const probe = health.admitHungModel("a", MODEL, at(2))
    expect(health.modelUnanswered("a", MODEL, "deadline", at(7))).toEqual({
      strikes: 4,
      heldUntil: at(11),
    })
    probe.release()
    expect(entry(health)).toEqual({ strikes: 4, until: at(11) })
  })

  test("a probe that never reports lets the next one go after the longest hold", () => {
    const health = held()
    health.admitHungModel("a", MODEL, at(2))
    expect(health.admitHungModel("a", MODEL, at(16)).admitted).toBe(false)
    expect(health.admitHungModel("a", MODEL, at(17)).admitted).toBe(true)
  })

  test("a pair with strikes but no hold is not gated", () => {
    const health = createHealthStore()
    health.modelUnanswered("a", MODEL, "deadline", T0)
    expect(health.admitHungModel("a", MODEL, T0).admitted).toBe(true)
    expect(health.admitHungModel("a", MODEL, T0).admitted).toBe(true)
  })
})

describe("the chain's gate over both", () => {
  const asked = (halfOpen: boolean) =>
    candidate(routingAccount("a"), 0, { halfOpen, upstreamModel: MODEL })

  test("a pair held since selection is dropped, and says it was the model", () => {
    expect(admitAttempt(held(), asked(false), at(1))).toEqual({
      admitted: false,
      refusal: "hung-model-held",
    })
  })

  test("a refusal by the model gives the account's own probe back", () => {
    const health = held()
    health.recordFailure("a", { kind: "rate-limited", message: "429" }, T0)
    const cooled = at(1)
    expect(admitAttempt(health, asked(true), cooled).admitted).toBe(false)
    expect(health.stateOf("a").probeHeldUntil).toBeNull()
  })

  test("a refusal by the account never spends the model's turn", () => {
    const health = held()
    health.recordFailure("a", { kind: "rate-limited", message: "429" }, T0)
    health.admitProbe("a", at(2))
    expect(admitAttempt(health, asked(true), at(2))).toEqual({
      admitted: false,
      refusal: "half-open-probe-in-flight",
    })
    expect(entry(health)?.probe).toBeUndefined()
  })

  test("admitted by both, one release frees both", () => {
    const health = held()
    health.recordFailure("a", { kind: "rate-limited", message: "429" }, T0)
    const turn = admitAttempt(health, asked(true), at(2))
    if (!turn.admitted) throw new Error("the probe was refused")
    expect(health.stateOf("a").probeHeldUntil).not.toBeNull()
    turn.release()
    expect(health.stateOf("a").probeHeldUntil).toBeNull()
    expect(entry(health)).toEqual({ strikes: 3, until: at(2) })
  })
})
