import { describe, expect, test } from "bun:test"
import {
  type AttemptFailure,
  inPlaceReason,
  NO_ATTEMPTS,
  planNextAttempt,
  recordAttempt,
} from "../../../src/services/routing"
import { account, candidates } from "./fixtures"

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
