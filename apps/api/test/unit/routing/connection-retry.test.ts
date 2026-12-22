import { describe, expect, test } from "bun:test"
import {
  type AttemptFailure,
  type BreakerOptions,
  HEALTHY,
  inPlaceReason,
  NO_ATTEMPTS,
  planNextAttempt,
  recordAttempt,
  recordFailure,
} from "../../../src/services/routing"
import { account, candidates, NOW } from "./fixtures"

/**
 * A dropped connection with nobody left to walk to (prod v2.83.1: one reset on a one-account pool
 * was the client's `503 no_healthy_account`). Pure: the planner asks the same account again,
 * bounded by `ROUTING_CONNECTION_RETRIES`, after `ROUTING_CONNECTION_RETRY_MS`.
 */

const reset: AttemptFailure = { kind: "connection", message: "upstream connection failed" }
const options = { connectionRetries: 1, connectionRetryMs: 250 }

describe("planning after a dropped connection", () => {
  test("one account: asked again once after the wait, then stop", () => {
    const solo = candidates(account("a"))
    let progress = recordAttempt(NO_ATTEMPTS, "a")
    const retry = planNextAttempt(solo, progress, reset, options)
    expect(retry).toMatchObject({ action: "retry-in-place", delayMs: 250, attempt: 1 })
    expect(retry.action === "retry-in-place" && retry.candidate.account.id).toBe("a")
    expect(inPlaceReason(retry)).toBe("reset")
    progress = recordAttempt(progress, "a", inPlaceReason(retry))
    expect(planNextAttempt(solo, progress, reset, options)).toMatchObject({ action: "stop" })
  })

  test("a sibling untried is asked first, with no wait", () => {
    const pool = candidates(account("a"), account("b"))
    const next = planNextAttempt(pool, recordAttempt(NO_ATTEMPTS, "a"), reset, options)
    expect(next).toMatchObject({ action: "attempt" })
    expect(next.action === "attempt" && next.candidate.account.id).toBe("b")
  })

  test("a timeout is not retried in place: its deadline already waited", () => {
    const timeout: AttemptFailure = { kind: "timeout", message: "deadline" }
    const solo = candidates(account("a"))
    expect(planNextAttempt(solo, recordAttempt(NO_ATTEMPTS, "a"), timeout, options)).toMatchObject({
      action: "stop",
    })
  })

  test("no retries configured: stops at once", () => {
    const solo = candidates(account("a"))
    expect(planNextAttempt(solo, recordAttempt(NO_ATTEMPTS, "a"), reset, {})).toMatchObject({
      action: "stop",
    })
  })
})

/**
 * A gateway that lost its own socket to the model server is the same event one hop further (prod,
 * 14 days to 2026-12-22: 75 requests on a lone account ended on a `502`/`503`/`504` that came back
 * in 30 to 1500 ms). One that waited out its deadline first has already been waited for.
 */
describe("planning after a gateway's own 5xx", () => {
  const gateway = (patch: Partial<AttemptFailure> = {}): AttemptFailure => ({
    kind: "server-error",
    status: 503,
    gatewayMs: 89,
    message: "upstream returned 503",
    ...patch,
  })
  const within = { ...options, gatewayRetryWithinMs: 3_000 }
  const solo = candidates(account("a"))
  const asked = recordAttempt(NO_ATTEMPTS, "a")

  test("a fast one is a dropped connection: the same wait, the same count", () => {
    const retry = planNextAttempt(solo, asked, gateway(), within)
    expect(retry).toMatchObject({ action: "retry-in-place", delayMs: 250, attempt: 1 })
    const again = recordAttempt(asked, "a", inPlaceReason(retry))
    expect(planNextAttempt(solo, again, gateway(), within)).toMatchObject({ action: "stop" })
    // One count for both: a socket dropped on the retry is not a fresh allowance.
    expect(planNextAttempt(solo, again, reset, within)).toMatchObject({ action: "stop" })
  })

  test("an untried sibling is asked first, with no wait", () => {
    const pool = candidates(account("a"), account("b"))
    const next = planNextAttempt(pool, asked, gateway(), within)
    expect(next).toMatchObject({ action: "attempt", candidate: { account: { id: "b" } } })
  })

  const stops: readonly (readonly [string, AttemptFailure, object])[] = [
    ["one that waited out its own deadline", gateway({ gatewayMs: 300_000 }), within],
    ["one exactly at the bound", gateway({ gatewayMs: 3_000 }), within],
    ["one that names its own wait", gateway({ retryAfterSeconds: 60 }), within],
    ["a 500, or any answer that is no gateway's", gateway({ gatewayMs: undefined }), within],
    ["the bound at 0", gateway({ gatewayMs: 0 }), { ...options, gatewayRetryWithinMs: 0 }],
    ["no retries configured", gateway(), { gatewayRetryWithinMs: 3_000 }],
    // The driver read the body: these have their own rules, whatever the status was.
    ["an overloaded backend", gateway({ kind: "overloaded" }), within],
    ["a spent limit", gateway({ kind: "rate-limited" }), within],
    ["a drained balance", gateway({ kind: "credits-exhausted" }), within],
    ["a refused credential", gateway({ kind: "auth" }), within],
    ["a refused request", gateway({ kind: "client-error" }), within],
  ]
  for (const [name, failure, given] of stops) {
    test(`${name} is not asked again`, () => {
      expect(planNextAttempt(solo, asked, failure, given)).toMatchObject({ action: "stop" })
    })
  }
})

describe("the strike of a request that was retried in place", () => {
  const failed = (patch: BreakerOptions = {}, from = HEALTHY) =>
    recordFailure(from, reset, NOW, patch)

  test("one incident, one strike: the retry's own failure adds none", () => {
    const first = failed()
    expect(first.consecutiveFailures).toBe(1)
    expect(failed({ retriedInPlace: true }, first)).toEqual(first)
  })

  test("a success that cleared the streak between the two leaves the retry's one strike", () => {
    expect(failed({ retriedInPlace: true }).consecutiveFailures).toBe(1)
  })

  test("a designated recovery attempt always counts", () => {
    const first = failed()
    const probed = failed({ retriedInPlace: true, recoveryProbe: true }, first)
    expect(probed).toMatchObject({ status: "cooling_down", consecutiveFailures: 2 })
  })
})
