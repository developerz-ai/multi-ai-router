import { describe, expect, test } from "bun:test"
import { classifySdkFailure } from "../../../src/providers/claude-sdk/errors"
import { SDK_FAILURE_RULES } from "../../../src/providers/claude-sdk/failure-rules"
import { createPassthrough } from "../../../src/providers/claude-sdk/tools/register"

/**
 * 101 finding 05.14: "Extra Usage gated" is provoked by the request (a client harness fingerprint,
 * `scrub.ts`) and fails identically on every account. It keeps its failover, but its classification
 * says `requestAttributable` so routing does not cool each account the chain tries.
 */

describe("a request-attributable refusal", () => {
  test("extra-usage-gated carries requestAttributable", () => {
    for (const [message, permanent] of [
      [
        "API Error: 400 Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage",
        true,
      ],
      ["You need extra usage for this request. Manage it at claude.ai/settings/usage", undefined],
    ] as const) {
      const { classification } = classifySdkFailure(new Error(message))
      expect(classification.signal).toBe("claude-sdk:extra-usage-gated")
      expect(classification.requestAttributable).toBe(true)
      expect(classification.retryable).toBe(true)
      // Waiting does not clear the fingerprint's own wording (prod: no retry burst ever recovered),
      // so a one-account chain ends as the request wall (failover.ts). The other is the account's.
      expect(classification.permanentForRequest).toBe(permanent)
    }
  })

  test("only the refusals the request provokes on every Claude transport alike carry it", () => {
    const flagged = SDK_FAILURE_RULES.filter((rule) => rule.requestAttributable).map(
      (rule) => rule.signal,
    )
    // structured-output-unsupported: R1, `structured-output-refusal.test.ts`;
    // server-tool-unsupported: `server-tool-refusal.test.ts`; tool-name-unsupported: below.
    expect(flagged).toEqual([
      "claude-sdk:structured-output-unsupported",
      "claude-sdk:server-tool-unsupported",
      "claude-sdk:tool-name-unsupported",
      "claude-sdk:extra-usage-gated",
      "claude-sdk:extra-usage-gated",
    ])
    for (const message of [
      "API Error: 429 rate limit exceeded",
      "Credit balance is too low",
      "OAuth token has expired",
      "prompt is too long",
      "something nobody recognises",
    ]) {
      expect(classifySdkFailure(new Error(message)).classification).not.toHaveProperty(
        "requestAttributable",
      )
    }
  })
})

test("a tool name this transport cannot hold is the request's 400, tried elsewhere first", () => {
  let failure: unknown
  try {
    createPassthrough({ tools: [{ name: "constructor" }] })
  } catch (error) {
    failure = error
  }
  const { classification } = classifySdkFailure(failure)
  expect(classification).toMatchObject({
    signal: "claude-sdk:tool-name-unsupported",
    status: 400,
    retryable: true,
    requestAttributable: true,
    permanentForRequest: true,
  })
})

test("an account out of Extra Usage is not a permanent refusal of the request", () => {
  // A top-up or a window's reset clears it, so a one-account chain keeps its `429` (rule 7).
  const spent = classifySdkFailure(
    new Error("You're out of extra usage. Add more at claude.ai/settings/usage"),
  )
  expect(spent.classification).toMatchObject({
    kind: "rate-limited",
    signal: "claude-sdk:extra-usage-gated",
  })
  expect(spent.classification.permanentForRequest).toBeUndefined()
  expect(spent.clientMessage).not.toContain("resending it unchanged")
})

/**
 * Prod 2026-12-26: one body drew "You're out of extra usage. Ask your workspace admin to add more so
 * you can keep going." on a Team seat whose plan window had just reopened, then "Third-party apps now
 * draw from your extra usage" on the next account. Only the second was read as the request's: the
 * seat was cooled, and the client was told its plan lacks the extended-context variant.
 */
test("out of Extra Usage worded for a workspace member is the same refusal, not the 1M variant's", () => {
  const member =
    "You're out of extra usage. Ask your workspace admin to add more so you can keep going."
  for (const error of [
    new Error(`API Error: 400 ${member}`),
    {
      message: JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: member },
      }),
      apiErrorStatus: 400,
    },
  ]) {
    const { classification, clientMessage } = classifySdkFailure(error)
    expect(classification).toMatchObject({
      kind: "rate-limited",
      status: 429,
      retryable: true,
      signal: "claude-sdk:extra-usage-gated",
      requestAttributable: true,
    })
    // A top-up clears it, so a one-account chain keeps its `429`.
    expect(classification.permanentForRequest).toBeUndefined()
    expect(clientMessage).not.toContain("extended-context")
  }
})
