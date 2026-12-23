import { describe, expect, test } from "bun:test"
import { scrubCredentials } from "@multi-ai-router/core"
import { dropQueryParams } from "../../src/logging/query-error"
import { REDACTED, redact, redactValue } from "../../src/logging/redact"

const STATEMENT = 'update "oauth_states" set "consumed_at" = $1 where "state" = $2'
/** A newline and a line shaped like a stack frame: what a pattern cannot tell from a real one. */
const VALUE = "canary-one\n    at canary-two (/srv/app.ts:1:1)"

/** The driver wrapper's own shape: the message quotes `query` and `params`, both also own fields. */
class QueryError extends Error {
  constructor(
    readonly query: string,
    readonly params: readonly unknown[],
    cause?: Error,
  ) {
    super(`Failed query: ${query}\nparams: ${params}`, { cause })
  }
}

describe("dropQueryParams", () => {
  test("the message and the stack keep the statement and lose the values", () => {
    const error = new QueryError(STATEMENT, ["2026-12-22", VALUE])
    const frames = (error.stack ?? "").split(VALUE)[1] ?? ""
    dropQueryParams(error)

    expect(error.message).toBe(`Failed query: ${STATEMENT}`)
    expect(error.params).toEqual([])
    expect(error.stack).not.toContain("canary")
    expect(error.stack).toContain(STATEMENT)
    expect(frames).toContain("query-error.test.ts")
    expect(error.stack).toEndWith(frames)
  })

  test("a failed statement below a wrapper, in an aggregate or in a cycle is cleaned too", () => {
    const first = new QueryError(STATEMENT, [VALUE])
    const second = new QueryError(STATEMENT, [VALUE], new Error("connect ECONNREFUSED"))
    const wrapper = new Error("two replicas failed", { cause: new AggregateError([first, second]) })
    first.cause = wrapper
    dropQueryParams(wrapper)

    for (const error of [first, second]) {
      expect(error.message).toBe(`Failed query: ${STATEMENT}`)
      expect(error.stack).not.toContain("canary")
    }
  })

  test("any other error, and anything that is not one, is left alone", () => {
    const error = Object.assign(new Error("params: kept"), { query: "select 1" })
    dropQueryParams(error)
    expect(error.message).toBe("params: kept")
    expect(() => dropQueryParams("Failed query: x\nparams: y")).not.toThrow()
    expect(() => dropQueryParams(undefined)).not.toThrow()
  })
})

describe("a failed statement in a log field", () => {
  test("an Error field keeps its wrapper and its cause around the statement", () => {
    const failed = new QueryError(STATEMENT, [VALUE], new Error("connect ECONNREFUSED"))
    const { error } = redact({ error: new Error("sign-in unavailable", { cause: failed }) })
    expect(error).toBe(`connect ECONNREFUSED ← Failed query: ${STATEMENT} ← sign-in unavailable`)
  })

  test("text already flattened loses everything after the marker, in both redactors", () => {
    const text = `boom ← Failed query: ${STATEMENT}\nparams: 2026-12-22,${VALUE}\n    at real (/x.ts:2:2)`
    const scrubbed = `boom ← Failed query: ${STATEMENT}\nparams: ${REDACTED}`
    expect(redactValue(text)).toBe(scrubbed)
    expect(scrubCredentials(text)).toBe(scrubbed)
  })

  test("a params line that no failed statement introduced is not touched", () => {
    const text = "invalid tool schema\nparams: must be an object"
    expect(redactValue(text)).toBe(text)
    expect(scrubCredentials(text)).toBe(text)
  })

  test("a run of statement markers with no params is scanned in linear time", () => {
    for (const text of [
      "Failed query: ".repeat(8 * 1024),
      `Failed query: ${"x".repeat(1 << 20)}`,
    ]) {
      const started = performance.now()
      redactValue(text)
      scrubCredentials(text)
      expect(performance.now() - started).toBeLessThan(500)
    }
  })
})
