import { describe, expect, test } from "bun:test"
import { miniMaxDriver } from "../../../../src/providers/drivers/minimax"
import { openAiOAuthDriver } from "../../../../src/providers/drivers/openai-oauth"
import { createRelayTerminal } from "../../../../src/services/dataplane/relay-terminal"
import { createResponseObserver } from "../../../../src/services/usage/response-observer"

const encoder = new TextEncoder()

function frame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function hooklessObserver() {
  return createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 1024,
  })
}

function codexObserver() {
  return createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 1024,
    descriptor: openAiOAuthDriver.responseObservation,
  })
}

describe("response observer under the codex stream-error hook", () => {
  test("a response.failed with code invalid_prompt classifies invalid-request", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "response.failed",
          response: { error: { code: "invalid_prompt", message: "fixture failure" } },
        }),
      ),
    )
    const facts = observer.finish()
    expect(facts.terminal).toBe("explicit_error")
    expect(facts.failure?.kind).toBe("invalid-request")
    expect(facts.failure?.signal).toBe("codex:stream-error:invalid_prompt")
    expect(facts.failure?.retryable).toBe(false)
    expect(facts.failure?.rateLimit).toBeNull()
  })

  test("a bare error event with top-level code invalid_request_error classifies invalid-request", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({ type: "error", code: "invalid_request_error", message: "fixture failure" }),
      ),
    )
    const facts = observer.finish()
    expect(facts.terminal).toBe("explicit_error")
    expect(facts.failure?.kind).toBe("invalid-request")
    expect(facts.failure?.signal).toBe("codex:stream-error:invalid_request_error")
  })

  test("an unknown code classifies server-error with the closed `other` signal", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(frame({ type: "error", code: "made_up", message: "fixture failure" })),
    )
    const facts = observer.finish()
    expect(facts.terminal).toBe("explicit_error")
    expect(facts.failure?.kind).toBe("server-error")
    expect(facts.failure?.signal).toBe("codex:stream-error:other")
  })

  test("a missing code classifies server-error with the closed `other` signal", () => {
    const observer = codexObserver()
    observer.observe(encoder.encode(frame({ type: "error", message: "fixture failure" })))
    const facts = observer.finish()
    expect(facts.terminal).toBe("explicit_error")
    expect(facts.failure?.kind).toBe("server-error")
    expect(facts.failure?.signal).toBe("codex:stream-error:other")
  })

  test("in-stream rate_limit_exceeded classifies rate-limited", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "response.failed",
          response: { error: { code: "rate_limit_exceeded" } },
        }),
      ),
    )
    const facts = observer.finish()
    expect(facts.failure?.kind).toBe("rate-limited")
    expect(facts.failure?.signal).toBe("codex:stream-error:rate_limit_exceeded")
  })

  test("in-stream account_deactivated classifies credits-exhausted", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "response.failed",
          response: { error: { code: "account_deactivated" } },
        }),
      ),
    )
    const facts = observer.finish()
    expect(facts.failure?.kind).toBe("credits-exhausted")
    expect(facts.failure?.signal).toBe("codex:stream-error:account_deactivated")
  })

  test("relay-terminal records the hook's signal as errorClass when the hook answered", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "response.failed",
          response: { error: { code: "invalid_prompt", message: "fixture failure" } },
        }),
      ),
    )
    const terminal = createRelayTerminal()
    terminal.observe(observer.finish())
    const verdict = terminal.finish(observer.finish())
    expect(verdict.errorClass).toBe("codex:stream-error:invalid_prompt")
    expect(verdict.failure?.kind).toBe("client-error")
  })

  test("a hookless driver still records upstream_protocol_error exactly as today", () => {
    const observer = hooklessObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "response.failed",
          response: { error: { code: "invalid_prompt", message: "fixture failure" } },
        }),
      ),
    )
    const terminal = createRelayTerminal()
    terminal.observe(observer.finish())
    const verdict = terminal.finish(observer.finish())
    expect(verdict.errorClass).toBe("upstream_protocol_error")
  })

  test("the codex hook never stores a provider message on facts.failure (redaction-safe)", () => {
    // The hook's `message` is logged, not stored on the usage row. `facts.failure` carries only the
    // bounded allowlisted signal, so a row that read this fact would never see the message.
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "error",
          code: "invalid_prompt",
          message: "do not persist this",
        }),
      ),
    )
    const facts = observer.finish()
    const row = JSON.stringify(facts.failure)
    expect(row).not.toContain("do not persist this")
    expect(facts.failure?.signal).toBe("codex:stream-error:invalid_prompt")
  })
})

describe("minimax closed base_resp signal stays bounded under the generic rule", () => {
  test("a MiniMax 1008 still classifies credits-exhausted with the closed base_resp-1008 signal", () => {
    const observer = createResponseObserver({
      dialect: "anthropic",
      operation: "messages",
      contentType: "application/json",
      maximumObservationBytes: 1024,
      descriptor: miniMaxDriver.responseObservation,
    })
    observer.observe(
      encoder.encode(JSON.stringify({ base_resp: { status_code: 1008, status_msg: "x" } })),
    )
    const facts = observer.finish()
    expect(facts.failure?.kind).toBe("credits-exhausted")
    expect(facts.failure?.signal).toBe("minimax:base_resp-1008")
  })
})

describe("a MiniMax in-body failure past the observation cap (#206)", () => {
  test.each([
    [
      "before the padding",
      (pad: string) => ({ base_resp: { status_code: 1008, status_msg: "x" }, content: pad }),
    ],
    [
      "after the padding",
      (pad: string) => ({ content: pad, base_resp: { status_code: 1008, status_msg: "x" } }),
    ],
    [
      "with a status_msg too large to keep (#207 review)",
      (pad: string) => ({
        content: pad,
        base_resp: { status_code: 1008, status_msg: "m".repeat(400) },
      }),
    ],
  ])("base_resp %s keeps its code through salvage", (_label, body) => {
    const observer = createResponseObserver({
      dialect: "anthropic",
      operation: "messages",
      contentType: "application/json",
      maximumObservationBytes: 1024,
      descriptor: miniMaxDriver.responseObservation,
    })
    observer.observe(encoder.encode(JSON.stringify(body("x".repeat(4096)))))
    const facts = observer.finish()
    expect(facts.failure?.kind).toBe("credits-exhausted")
    expect(facts.failure?.signal).toBe("minimax:base_resp-1008")
  })
})

describe("errorClass from a driver hook, through relay-terminal", () => {
  test("a MiniMax in-body failure records its closed base_resp signal as errorClass", () => {
    const observer = createResponseObserver({
      dialect: "anthropic",
      operation: "messages",
      contentType: "application/json",
      maximumObservationBytes: 1024,
      descriptor: miniMaxDriver.responseObservation,
    })
    observer.observe(
      encoder.encode(JSON.stringify({ base_resp: { status_code: 1008, status_msg: "x" } })),
    )
    const terminal = createRelayTerminal()
    terminal.observe(observer.finish())
    expect(terminal.finish(observer.finish()).errorClass).toBe("minimax:base_resp-1008")
  })

  test.each([
    ["an upstream sentence", "codex:stream-error:Invalid prompt: we refused it"],
    ["no driver prefix", "invalid_prompt"],
    ["an unbounded value", `codex:${"x".repeat(100)}`],
  ])(
    "a hook signal outside the closed shape (%s) falls back to upstream_protocol_error",
    (_label, signal) => {
      const observer = createResponseObserver({
        dialect: "openai-responses",
        operation: "messages",
        contentType: "text/event-stream",
        maximumObservationBytes: 1024,
        descriptor: {
          terminalPolicy: "evidence-only",
          inspectPayload: (payload) =>
            (payload as { type?: string }).type === "response.failed"
              ? { kind: "server-error", status: 200, retryable: true, signal, rateLimit: null }
              : null,
        },
      })
      observer.observe(encoder.encode(frame({ type: "response.failed", response: {} })))
      const terminal = createRelayTerminal()
      terminal.observe(observer.finish())
      expect(terminal.finish(observer.finish()).errorClass).toBe("upstream_protocol_error")
    },
  )
})

describe("codex terminal-frame diagnostics surface through usage without changing accounting", () => {
  test("a later lost terminal keeps its diagnostics separate from an earlier decode loss", () => {
    const observer = hooklessObserver()
    observer.observe(new Uint8Array([100, 97, 116, 97, 58, 32, 255, 10, 10]))
    const truncated = `{"type":"response.completed","padding":"${"x".repeat(4096)}`
    observer.observe(encoder.encode(`event: response.completed\ndata: ${truncated}\n\n`))
    const facts = observer.finish()
    expect(facts.unavailableReason).toBe("decode")
    expect(facts.unavailableDiagnostics).toBeNull()
    expect(facts.unavailableSalvage).toBeNull()
    expect(facts.diagnostics).toEqual({
      malformed: true,
      scannedFrameLength: encoder.encode(truncated).length,
    })
  })

  test("first lost frame keeps its own diagnostics after another malformed frame", () => {
    const observer = hooklessObserver()
    const truncated = `{"type":"response.completed","padding":"${"x".repeat(4096)}`
    observer.observe(encoder.encode(`data: ${truncated}\n\ndata: {bad}\n\n`))
    const facts = observer.finish()
    expect(facts.unavailableSalvage).not.toBeNull()
    expect(facts.unavailableDiagnostics?.scannedFrameLength).toBe(encoder.encode(truncated).length)
  })

  test("in-cap failure does not inherit a preceding over-cap creation diagnostic", () => {
    const observer = codexObserver()
    observer.observe(encoder.encode(frame({ type: "response.created", padding: "x".repeat(4096) })))
    observer.observe(
      encoder.encode(
        frame({ type: "response.failed", response: { error: { code: "invalid_prompt" } } }),
      ),
    )
    const facts = observer.finish()
    expect(facts.terminal).toBe("explicit_error")
    expect(facts.diagnostics).toBeNull()
  })
  test.each([false, true])(
    "a throwing payload hook marks evidence unavailable without malformed JSON, over cap %s",
    (overCap) => {
      const observer = createResponseObserver({
        dialect: "openai-responses",
        operation: "messages",
        contentType: "text/event-stream",
        maximumObservationBytes: 1024,
        onPayload: () => {
          throw new Error("hook failure")
        },
      })
      observer.observe(
        encoder.encode(
          frame({ type: "response.completed", padding: "x".repeat(overCap ? 4096 : 1) }),
        ),
      )
      const facts = observer.finish()
      expect(facts.evidenceUnavailable).toBe(true)
      expect(facts.diagnostics?.malformed).not.toBe(true)
    },
  )
  test("a malformed terminal frame sets diagnostics.malformed and scannedFrameLength while usage stays unchanged", () => {
    const observer = hooklessObserver()
    const malformed = 'data: {"type":"response.completed","usage":{"\n\n'
    observer.observe(encoder.encode(malformed))
    const facts = observer.finish()
    expect(facts.diagnostics).toMatchObject({ malformed: true })
    expect(typeof facts.diagnostics?.scannedFrameLength).toBe("number")
    expect(facts.diagnostics?.scannedFrameLength).toBeGreaterThan(0)
    expect(facts.counts).toEqual({
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(facts.reportedCost).toBeNull()
  })

  test("an over-cap terminal frame sets diagnostics with frame length while usage stays unchanged", () => {
    const observer = hooklessObserver()
    const padding = "x".repeat(4000)
    const overCap = `data: {"type":"response.completed","usage":{"input_tokens":${padding}}}\n\n`
    observer.observe(encoder.encode(overCap))
    const facts = observer.finish()
    expect(facts.diagnostics?.scannedFrameLength).toBeGreaterThan(0)
    expect(facts.counts).toEqual({
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(facts.reportedCost).toBeNull()
    const dumped = JSON.stringify(facts)
    expect(dumped).not.toContain(padding)
  })

  test("an explicitly incomplete terminal frame carries incompleteReason while usage stays unchanged", () => {
    const observer = codexObserver()
    observer.observe(
      encoder.encode(
        frame({
          type: "response.incomplete",
          response: {
            status: "incomplete",
            incomplete_details: { reason: "max_messages" },
          },
        }),
      ),
    )
    const facts = observer.finish()
    expect(facts.incompleteReason).toBe("unknown")
    expect(facts.upstreamIncompleteReason).toEqual({ reason: "max_messages", length: null })
    expect(facts.counts).toEqual({
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(facts.reportedCost).toBeNull()
  })

  test("diagnostics never include frame content, credentials, or request content", () => {
    const observer = hooklessObserver()
    const secret = "sk-LIVEKEY-123"
    const requestId = "req_999"
    // A malformed frame carrying a key and a request id; neither reaches the diagnostic.
    const withCreds = `data: {"type":"response.completed","usage":{"key":"${secret}","id":"${requestId}"}\n\n`
    observer.observe(encoder.encode(withCreds))
    const facts = observer.finish()
    const dumped = JSON.stringify(facts)
    expect(dumped).not.toContain(secret)
    expect(dumped).not.toContain(requestId)
    expect(facts.diagnostics?.malformed).toBe(true)
    expect(typeof facts.diagnostics?.scannedFrameLength).toBe("number")
  })
})
