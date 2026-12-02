import { describe, expect, test } from "bun:test"
import {
  type AttemptFailure,
  type FailoverProgress,
  HEALTHY,
  NO_ATTEMPTS,
  noteRequestAttributable,
  planNextAttempt,
  recordAttempt,
  recordFailure,
} from "../../../src/services/routing"
import { account, candidates, NOW } from "./fixtures"

// Plan 101, 05.14 (ruled): an Agent-SDK refusal provoked by the request's own content
// (`claude-sdk:extra-usage-gated`) fails over with no cooldown and no breaker strike; a second such
// answer in one chain ends it as a request wall, never a router 429.
const gated: AttemptFailure = {
  kind: "rate-limited",
  status: 429,
  message: "claude-sdk:extra-usage-gated",
  requestAttributable: true,
  // Since 2.77.0 (`claude-sdk/failure-rules-quota.ts`): the body's fingerprint is refused on any clock.
  permanentForRequest: true,
}
const chain = candidates(account("a"), account("b"), account("c"))

function answered(...ids: readonly string[]): FailoverProgress {
  return ids.reduce(
    (progress, id) => noteRequestAttributable(recordAttempt(progress, id), gated),
    NO_ATTEMPTS,
  )
}

describe("a request-attributable refusal", () => {
  test("never strikes the breaker, however often it repeats", () => {
    let state = HEALTHY
    for (let i = 0; i < 10; i++) state = recordFailure(state, gated, NOW)
    expect(state).toBe(HEALTHY)
  })

  test("the first one fails over to the next account", () => {
    const decision = planNextAttempt(chain, answered("a"), gated)
    expect(decision.action === "attempt" && decision.candidate.account.id).toBe("b")
  })

  test("the second one in a chain ends it as a request wall", () => {
    expect(planNextAttempt(chain, answered("a", "b"), gated)).toEqual({
      action: "stop",
      reason: "request-wall",
    })
  })

  test("the threshold is an option", () => {
    const decision = planNextAttempt(chain, answered("a", "b"), gated, { requestWallAfter: 3 })
    expect(decision.action === "attempt" && decision.candidate.account.id).toBe("c")
  })

  for (const signal of [
    "claude-sdk:structured-output-unsupported",
    "claude-sdk:server-tool-unsupported",
  ]) {
    test(`a lone ${signal}, with no untried candidate left, is a request wall (slice 09 R1)`, () => {
      const uncarried: AttemptFailure = {
        kind: "server-error",
        status: 400,
        message: signal,
        requestAttributable: true,
        permanentForRequest: true,
      }
      const progress = noteRequestAttributable(recordAttempt(NO_ATTEMPTS, "a"), uncarried)
      expect(planNextAttempt(candidates(account("a")), progress, uncarried)).toEqual({
        action: "stop",
        reason: "request-wall",
      })
    })
  }

  // Through 2.76.1 this asserted the opposite ("clears with time … keeps its held 429"). Prod
  // 2026-11-23: one session's body drew 873 such refusals over seven hours on a one-account pool,
  // each a fresh upstream turn the `429` invited.
  test("a lone extra-usage-gated refusal on a one-account pool is the request wall", () => {
    expect(planNextAttempt(candidates(account("a")), answered("a"), gated)).toEqual({
      action: "stop",
      reason: "request-wall",
    })
  })

  test("a request-attributable refusal a clock does clear keeps its held answer", () => {
    const clearing: AttemptFailure = { ...gated, permanentForRequest: false }
    const progress = noteRequestAttributable(recordAttempt(NO_ATTEMPTS, "a"), clearing)
    expect(planNextAttempt(candidates(account("a")), progress, clearing)).toEqual({
      action: "stop",
      reason: "attempts-exhausted",
    })
  })

  test("not while an untried candidate remains, nor when another kind of failure preceded it", () => {
    const first = planNextAttempt(candidates(account("a"), account("b")), answered("a"), gated)
    expect(first.action === "attempt" && first.candidate.account.id).toBe("b")

    const mixed = noteRequestAttributable(
      recordAttempt(recordAttempt(NO_ATTEMPTS, "a"), "b"),
      gated,
    )
    expect(planNextAttempt(candidates(account("a"), account("b")), mixed, gated)).not.toEqual({
      action: "stop",
      reason: "request-wall",
    })
  })

  test("an ordinary failure folds nothing into the count", () => {
    const progress = noteRequestAttributable(NO_ATTEMPTS, { requestAttributable: undefined })
    expect(progress).toBe(NO_ATTEMPTS)
  })
})
