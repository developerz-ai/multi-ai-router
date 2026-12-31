import { describe, expect, test } from "bun:test"
import { classifySdkFailure, readSdkFailure, STDERR_TAIL_LIMIT } from "../../../src/providers"
import { fastRefusal } from "../../../src/providers/claude-fast/response"
import { SdkResultError } from "../../../src/providers/claude-sdk/result-error"
import type { UpstreamFailureKind } from "../../../src/providers/types"
import { failoverKind } from "../../../src/services/dataplane/attempt"
import { HEALTHY, recordFailure } from "../../../src/services/routing"

/**
 * SDK failures arrive as prose, so these tests pin the substring table itself
 * (docs/idea/11-anthropic-agent-sdk.md §9) — and, more importantly, the two rules that keep the
 * table from lying: a crash is never re-read as an auth failure off its stderr, and the SDK's own
 * words never become the sentence a client reads.
 */

function crash(message: string, stderr: string): Error {
  return Object.assign(new Error(message), { stderr })
}

describe("classifying an Agent-SDK failure", () => {
  test("an expired credential is an auth failure: the account is parked needs_reauth and the chain walks on", () => {
    for (const message of [
      "OAuth token has expired. Please run /login",
      "Not logged in. Run `claude login` first",
    ]) {
      const { classification } = classifySdkFailure(new Error(message))

      expect(classification.kind).toBe("auth")
      expect(classification.status).toBe(401)
      // The account needs a human and is parked `needs_reauth` for one; the *request* is not its
      // problem — zero bytes are on the wire, so the chain continues to the next candidate. Nothing
      // here refreshes a token: the SDK owns it (§3).
      expect(classification.retryable).toBe(true)
      expect(classification.signal).toBe("claude-sdk:credential-expired")
    }
  })

  test("a spent window is rate limited, retryable, and carries no invented reset", () => {
    for (const message of [
      "Claude AI usage limit reached|1751200000",
      "API Error: rate limit exceeded",
    ]) {
      const { classification } = classifySdkFailure(new Error(message))

      expect(classification.kind).toBe("rate-limited")
      expect(classification.status).toBe(429)
      expect(classification.retryable).toBe(true)
      // The reset instant belongs to `rate_limit_event`, which reported it on the query stream.
      expect(classification.rateLimit).toBeNull()
    }
  })

  /**
   * The wording a spent *plan window* actually uses — recorded verbatim from a Max subscription at
   * 100% of its weekly allowance. It shares no phrase with the two above, so it used to fall all
   * the way through to `UNCLASSIFIED`: a `500`-shaped unknown for the most ordinary thing a pooled
   * subscription does, and the reason that account showed no diagnosis at all.
   */
  test("a spent plan window is a cooldown, in the wording the plan itself uses", () => {
    for (const message of [
      "You've hit your weekly limit · resets Jul 30, 11pm (UTC)",
      "You've hit your 5-hour limit · resets 4pm",
    ]) {
      const { classification } = classifySdkFailure(new Error(message))

      expect(classification.kind).toBe("rate-limited")
      expect(classification.status).toBe(429)
      // Never `auth`: parking a working subscription at `needs_reauth` for a window a clock
      // reopens is the exact confusion non-negotiable 7 forbids.
      expect(classification.retryable).toBe(true)
    }
  })

  test("the word 'limit' alone does not make a failure a cooldown", () => {
    const { classification } = classifySdkFailure(
      new Error("the configured context limit is not valid for this model"),
    )

    expect(classification.kind).not.toBe("rate-limited")
  })

  test("a stale session is its own class, not a server error", () => {
    const { classification } = classifySdkFailure(
      new Error("No conversation found with session ID: 4f2b-…"),
    )

    expect(classification.kind).toBe("stale-session")
    // Recovery is a replay on the *same* account, so this must not walk the chain to the next one.
    expect(classification.retryable).toBe(false)
    expect(classification.signal).toBe("claude-sdk:session-not-found")
  })

  test("a busy session is distinguished from a stale one", () => {
    const { classification } = classifySdkFailure(
      new Error("Session 4f2b is currently running as a background agent"),
    )

    expect(classification.kind).toBe("busy-session")
    expect(classification.retryable).toBe(false)
    expect(classification.status).toBe(503)
  })

  test("an overage-only variant cools down rather than reporting a dead balance", () => {
    const { classification } = classifySdkFailure(
      new Error("This request requires extra usage credits (claude-sonnet-4-5[1m])"),
    )

    // `cooling_down`, never `exhausted`: the included window it falls back to refills on a clock.
    expect(classification.kind).toBe("rate-limited")
    expect(classification.signal).toBe("claude-sdk:overage-required")
  })

  /**
   * The CLI's own long-context wording, verbatim from the 0.3.220 binary's extended-context error
   * detector — neither sentence contains "1m", so both fell through the paired-fragment rule to
   * `unknown` before the phrases were added.
   */
  test("the CLI's long-context overage sentences cool down too, in both verbatim forms", () => {
    for (const message of [
      "Extra usage is required for long context requests with this model",
      "Usage credits are required for long context requests",
      "This account has run out of extra usage for this billing period",
    ]) {
      const { classification } = classifySdkFailure(new Error(message))

      expect(classification.kind).toBe("rate-limited")
      expect(classification.status).toBe(429)
      expect(classification.signal).toBe("claude-sdk:overage-required")
    }
  })

  /**
   * Non-negotiable 7's other half: out of credits is a billing failure — `402`,
   * `exhausted`, eligible for bounded rechecks and never conflated with a window a clock reopens. The phrase
   * is the CLI's own error constant ("Credit balance is too low", 0.3.220 binary), which is also
   * how the API's raw sentence words it.
   */
  test("a drained credit balance is credits-exhausted, 402, and its own signal", () => {
    for (const message of [
      "API Error: Credit balance is too low",
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    ]) {
      const { classification, clientMessage } = classifySdkFailure(new Error(message))

      expect(classification.kind).toBe("credits-exhausted")
      expect(classification.status).toBe(402)
      expect(classification.signal).toBe("claude-sdk:credit-balance")
      // Fail over, yes — the next account may be funded. Only the bounded recheck can retry this one automatically.
      expect(classification.retryable).toBe(true)
      expect(clientMessage).not.toContain("Plans & Billing")
    }
  })

  test("Claude's renewal notice is a billing failure on SDK and fast paths", async () => {
    const message =
      "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://example.invalid"
    const sdk = classifySdkFailure(new Error(message))
    const fast = fastRefusal(
      new Response(null, { status: 403 }),
      JSON.stringify({ error: { type: "permission_error", message } }),
    )
    const expected = "Claude could not use this subscription. Check its renewal and payment status."
    for (const result of [sdk, fast.failure]) {
      expect(result.classification).toMatchObject({
        kind: "credits-exhausted",
        signal: "claude-sdk:subscription-billing",
        status: 402,
        retryable: true,
        rateLimit: null,
      })
      expect(result.clientMessage).toBe(expected)
    }
    expect(fast.response.status).toBe(402)
    expect(await fast.response.json()).toEqual({
      type: "error",
      error: { type: "api_error", message: expected },
    })
    expect(classifySdkFailure(crash("process exited", message)).classification.kind).toBe(
      "subprocess-crash",
    )
    expect(
      classifySdkFailure(new Error(`API Error: 400 invalid field "${message}"`)).classification
        .kind,
    ).toBe("invalid-request")
  })

  test("'credits' in a long-context sentence never reads as a dead balance", () => {
    const { classification } = classifySdkFailure(
      new Error("Usage credits are required for long context requests"),
    )
    expect(classification.kind).toBe("rate-limited")
    expect(classification.kind).not.toBe("credits-exhausted")
  })

  test("a subprocess exit is a crash, retryably, and says so", () => {
    const { classification } = classifySdkFailure(
      crash("Claude Code process exited with code 1", "panic: cannot open config"),
    )

    expect(classification.kind).toBe("subprocess-crash")
    expect(classification.status).toBe(502)
    // Another account's subprocess may well be fine.
    expect(classification.retryable).toBe(true)
  })

  test("a 401 buried in a crash's stderr does not mark the account needs_reauth", () => {
    const { classification } = classifySdkFailure(
      crash("Claude Code process exited with code 1", "fetch failed: 401 from some other host"),
    )

    // The bug this rule exists to avoid: an exit-1 heuristic that reports every crash as an auth
    // failure drops a working account out of routing until a human logs in again.
    expect(classification.kind).toBe("subprocess-crash")
  })

  test("a bare status in the message is still read, when nothing more specific matched", () => {
    expect(classifySdkFailure(new Error("API Error: 401 {}")).classification.kind).toBe("auth")
    expect(classifySdkFailure(new Error("API Error: 429 {}")).classification.kind).toBe(
      "rate-limited",
    )
    // A whole word, so an id that merely contains the digits is not a status.
    expect(classifySdkFailure(new Error("request req_11401 failed")).classification.kind).toBe(
      "unknown",
    )
  })

  test.each<[UpstreamFailureKind, string]>([
    ["invalid-request", "API Error: 400 messages.401.content.0: bad"],
    ["invalid-request", "API Error: 400 messages.429.content.0: bad"],
    ["overloaded", "API Error: 503 upstream connect error"],
    ["server-error", "API Error: 500 Internal server error"],
    ["server-error", "API Error: 403 <!DOCTYPE html><title>Attention Required!</title>"],
    // With no status at the head, a number inside a field path is still not one.
    ["unknown", "messages.401.content.0: bad"],
    ["unknown", "tools[429].name: bad"],
    ["auth", "Request failed with status code 401."],
  ])("the status the CLI writes is the one it means: %s for %s", (kind, message) => {
    expect(classifySdkFailure(new Error(message)).classification.kind).toBe(kind)
    expect(classifySdkFailure(message).classification.kind).toBe(kind)
  })

  // The router-authored rules. An unclassed version of any of these throws was a `502` that blamed
  // the SDK and — through the breaker's default arm — punished a healthy account for the client's
  // own request shape, which is the exact confusion these rows exist to prevent.
  test("a tool_choice the request's own tools cannot satisfy is the client's 400, never the account's", () => {
    for (const message of [
      'tool_choice forced the tool "ghost", which is not among the declared tools',
      'tool_choice is "any", which requires a tool call, but the request declared no tools',
    ]) {
      const { classification } = classifySdkFailure(new Error(message))
      const kind = failoverKind(classification.kind, classification.status)

      expect(classification.kind).toBe("invalid-request")
      expect(classification.status).toBe(400)
      // A bad request is bad at every account: nothing to retry, and the `client-error` kind the
      // breaker exempts — "it says nothing about this one's health".
      expect(classification.retryable).toBe(false)
      expect(classification.signal).toBe("claude-sdk:tool-choice-unsatisfiable")
      expect(kind).toBe("client-error")
      expect(recordFailure(HEALTHY, { kind, message }, new Date(0)).consecutiveFailures).toBe(0)
    }
  })

  // The same `400`, for the near miss `request.ts` throws: a recognized variant with an unreadable
  // payload is a client that misspelt a force, not an account that failed.
  test("a tool_choice shape this router cannot read is the same client 400, not an unknown 502", () => {
    const message =
      'tool_choice\'s type "tool" is recognized but its payload is one this router cannot read'
    const { classification } = classifySdkFailure(new Error(message))

    expect(classification.kind).toBe("invalid-request")
    expect(classification.status).toBe(400)
    expect(classification.retryable).toBe(false)
    expect(classification.signal).toBe("claude-sdk:tool-choice-unsatisfiable")
    expect(failoverKind(classification.kind, classification.status)).toBe("client-error")
  })

  test("a forced call the drained turn never made is a server failure that fails over", () => {
    const message = "tool_choice forced a tool call, but the turn completed without one"
    const { classification, clientMessage } = classifySdkFailure(new Error(message))

    expect(classification.kind).toBe("server-error")
    expect(classification.status).toBe(502)
    // The turn ran and did not comply — an upstream failure, so the next account gets its chance.
    expect(classification.retryable).toBe(true)
    expect(classification.signal).toBe("claude-sdk:forced-tool-unmet")
    expect(failoverKind(classification.kind, classification.status)).toBe("server-error")
    // Router-authored, per the module rule: the throw's own sentence stays in the log field.
    expect(clientMessage).not.toContain("the turn completed without one")
    expect(classification.message).toBe(message)
  })

  test("an unrecognized failure is named unknown rather than guessed at", () => {
    const { classification, clientMessage } = classifySdkFailure(
      new Error("something went sideways"),
    )

    expect(classification.kind).toBe("unknown")
    expect(classification.status).toBe(502)
    expect(classification.signal).toBe("claude-sdk:unclassified")
    expect(clientMessage).not.toContain("sideways")
    // The flag and the chain agree: an unreadable failure is one account failing, and the `502`
    // reads as `server-error`, so the next account gets its turn.
    expect(classification.retryable).toBe(true)
    expect(failoverKind(classification.kind, classification.status)).toBe("server-error")
  })

  test("the client sentence is router-authored and the SDK's own words stay in the log field", () => {
    const raw = "OAuth token has expired for /data/accounts/sub/.credentials.json"
    const { classification, clientMessage } = classifySdkFailure(new Error(raw))

    expect(clientMessage).toBe("the account's Claude subscription needs re-authenticating")
    expect(clientMessage).not.toContain("/data/accounts")
    // Kept for the log line, where the redactor sees it — never rendered into a response body.
    expect(classification.message).toBe(raw)
  })
})

describe("reading what a throw carries", () => {
  test("a thrown string and a thrown error are both matched", () => {
    expect(readSdkFailure("Not logged in").message).toBe("Not logged in")
    expect(classifySdkFailure("Not logged in").classification.kind).toBe("auth")
  })

  test("stderr is bounded to its tail, where the cause is", () => {
    const stderr = `${"x".repeat(STDERR_TAIL_LIMIT * 2)}the real reason`
    const text = readSdkFailure(crash("exited with code 1", stderr))

    expect(text.stderrTail).toHaveLength(STDERR_TAIL_LIMIT)
    expect(text.stderrTail.endsWith("the real reason")).toBe(true)
  })

  test("a throw with nothing readable still classifies rather than throwing again", () => {
    for (const value of [null, undefined, 42, {}]) {
      const { classification } = classifySdkFailure(value)

      expect(classification.kind).toBe("unknown")
      expect(classification.message).toBeUndefined()
    }
  })
})

describe("a 403 is read by what it refuses", () => {
  const read = (message: string) => {
    const error = Object.assign(new Error(message), { apiErrorStatus: 403 })
    return classifySdkFailure(error).classification
  }
  const body = (message: string) =>
    JSON.stringify({ type: "error", error: { type: "permission_error", message } })

  test("one model on this plan: the model is held, the credential is not parked", () => {
    for (const message of [
      "Your organization does not have access to claude-opus-9",
      "You do not have access to the requested model",
      "The model: claude-opus-9 is not available on your plan",
    ])
      expect(read(body(message))).toMatchObject({
        kind: "model-unsupported",
        signal: "claude-sdk:model-forbidden",
      })
  })

  test("an edge page says nothing about the credential", () => {
    for (const page of ["<!DOCTYPE html><title>Attention Required!</title>", "<html><body>no"])
      expect(read(page)).toMatchObject({
        kind: "server-error",
        signal: "claude-sdk:edge-forbidden",
      })
  })

  test("the credential itself still needs a human", () => {
    for (const message of [
      "OAuth authentication is currently not allowed for this organization.",
      "This organization has been disabled.",
      "",
    ])
      expect(read(body(message)).kind).toBe("auth")
  })
})

describe("a spent model-family window", () => {
  test("is the model's on this account, never the account's", () => {
    for (const message of [
      "You've hit your Opus limit · resets Jul 30, 11pm (UTC)",
      "You've reached your Fable limit",
      "You've hit your weekly Sonnet limit",
      "You've reached your Fable 5 limit",
      "You've hit your Mythos 5.1 weekly limit",
      "Fable 5 requires usage credits. Run /model to switch.",
      "API Error: 429 Opus requires usage credits.",
    ])
      expect(classifySdkFailure(new Error(message)).classification).toMatchObject({
        kind: "rate-limited",
        signal: "claude-sdk:model-window-spent",
        modelScoped: true,
      })
  })

  test("whatever status came beside it", () => {
    for (const status of [400, 429])
      expect(
        classifySdkFailure(
          Object.assign(new Error("Fable 5 requires usage credits"), { apiErrorStatus: status }),
        ).classification.signal,
      ).toBe("claude-sdk:model-window-spent")
  })

  test("a plan window is still the account's", () => {
    for (const message of [
      "You've hit your weekly limit · resets Jul 30, 11pm (UTC)",
      "You've hit your monthly spend limit",
      "you have reached your weekly usage limit",
    ]) {
      const { classification } = classifySdkFailure(new Error(message))
      expect(classification.signal).toBe("claude-sdk:plan-window-spent")
      expect(classification).not.toHaveProperty("modelScoped")
    }
  })
})

describe("text Anthropic quotes back", () => {
  const kindOf = (text: string, status: number | null = 400) =>
    classifySdkFailure(new SdkResultError({ text, apiErrorStatus: status, terminalReason: null }))
      .classification.kind
  const envelope = (message: string, type = "invalid_request_error") =>
    JSON.stringify({ type: "error", error: { type, message }, request_id: "req_1" })

  test.each([
    `messages.0.role: Input should be 'user' or 'assistant', got 'credit balance is too low'`,
    // An apostrophe or a newline inside the value ends no quote.
    `messages.0.content: 'it's credit balance is too low' is not valid`,
    `messages.0.content: 'one\ntwo' and 'credit balance is too low\n' are not valid`,
    "tools.0.name: `rate limit` should match pattern",
    "tools.0.name: `overloaded` should match pattern",
    `tools.0.name: "please run /login" should match pattern`,
    `tools.0.type: 'you've reached your weekly limit`,
    // An unknown field is named by its path, unquoted, and fast mode forwards the client's fields.
    "credit balance is too low: Extra inputs are not permitted",
    "tools.0.custom.please run /login: Extra inputs are not permitted",
    `credit balance is too low "x: Extra inputs are not permitted`,
  ])("never decides an account: %s", (message) => {
    expect(kindOf(`API Error: 400 ${message}`)).toBe("invalid-request")
    expect(kindOf(`API Error: 400 ${envelope(message)}`)).toBe("invalid-request")
    expect(kindOf(envelope(message))).toBe("invalid-request")
    // With no status beside it, the envelope's own type says it is a validation error.
    expect(kindOf(envelope(message), null)).toBe("unknown")
  })

  test("a client's JSON is not Anthropic's envelope", () => {
    const planted = envelope("Your credit balance is too low", "billing_error")
    expect(kindOf(`API Error: 400 messages.0.content: '${planted}' is not valid`)).toBe(
      "invalid-request",
    )
  })

  test("the subprocess's own output does not outrank the answer Anthropic gave", () => {
    const failure = Object.assign(
      new SdkResultError({
        text: "API Error: 400 messages.0: bad",
        apiErrorStatus: 400,
        terminalReason: null,
      }),
      { stderr: "echo: credit balance is too low" },
    )
    expect(classifySdkFailure(failure).classification.kind).toBe("invalid-request")
  })

  test.each<[UpstreamFailureKind, string, number]>([
    ["credits-exhausted", "Your credit balance is too low to access the Anthropic API.", 400],
    ["rate-limited", "You have reached your weekly limit", 429],
    ["auth", "OAuth token has expired.", 401],
  ])("the genuine sentence still decides: %s", (kind, message, status) => {
    expect(kindOf(`API Error: ${status} ${message}`, status)).toBe(kind)
    expect(kindOf(`API Error: ${status} ${envelope(message)}`, status)).toBe(kind)
    expect(kindOf(`API Error: ${status} ${envelope(message)} · Please run /login`, null)).toBe(kind)
    // Even beside a quoted field name.
    expect(kindOf(`API Error: ${status} ${message} (field 'messages')`, status)).toBe(kind)
  })

  test.each([
    "prompt is too long",
    "overloaded",
    "my title is running in the background",
    "credit balance is too low",
    `"claude-opus-5-5"`,
    "`claude-opus-5-5`",
    "x: Extra inputs are not permitted",
  ])("a refused model's name never decides more than the model: %s", (name) => {
    const cli = `There's an issue with the selected model (${name}). It may not exist or you may not have access to it.`
    const forbidden = `Your organization does not have access to model: ${name}`
    expect(kindOf(envelope(`model: ${name}`, "not_found_error"), 404)).toBe("model-unsupported")
    expect(kindOf(envelope(forbidden, "permission_error"), 403)).toBe("model-unsupported")
    for (const status of [404, null]) expect(kindOf(cli, status)).toBe("model-unsupported")
  })

  test.each([429, 529])("stderr does not turn a %d into the client's own error", (status) => {
    const failure = Object.assign(
      new SdkResultError({
        text: `API Error: ${status} refused`,
        apiErrorStatus: status,
        terminalReason: null,
      }),
      { stderr: "echo: prompt is too long" },
    )
    expect(classifySdkFailure(failure).classification.kind).not.toBe("invalid-request")
  })

  test("the log keeps the whole sentence", () => {
    const text = `API Error: 400 ${envelope("bad 'credit balance is too low'")}`
    expect(
      classifySdkFailure(new SdkResultError({ text, apiErrorStatus: 400, terminalReason: null }))
        .classification.message,
    ).toContain("'credit balance is too low'")
  })
})
