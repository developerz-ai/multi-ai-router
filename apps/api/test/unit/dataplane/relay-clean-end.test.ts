import { describe, expect, test } from "bun:test"
import type { Dialect } from "@multi-ai-router/core"
import { cleanEndFault } from "../../../src/services/dataplane/relay-clean-end"
import { createRelayTerminal } from "../../../src/services/dataplane/relay-terminal"
import { createResponseObserver } from "../../../src/services/usage/response-observer"

/** The facts a body leaves once it ended cleanly, read by the observer the relay already runs. */
function ended(
  dialect: Dialect,
  contentType: string,
  body: string,
  maximumObservationBytes = 1024,
) {
  const observer = createResponseObserver({
    dialect,
    operation: "messages",
    contentType,
    maximumObservationBytes,
  })
  observer.observe(new TextEncoder().encode(body))
  return observer.finish()
}

const SSE = "text/event-stream"
const JSON_TYPE = "application/json"
const delta =
  'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"x"}}\n\n'

/** A Chat content delta for one choice. */
const chatDelta = (index: number) =>
  `data: {"choices":[{"index":${index},"delta":{"content":"x"},"finish_reason":null}]}\n\n`

describe("cleanEndFault", () => {
  test("an Anthropic stream with no message_stop and no stated stop_reason was truncated", () => {
    expect(cleanEndFault(ended("anthropic", SSE, delta), SSE)).toBe("truncated")
  })

  test("a stop_reason stated in a message_delta with no usage is still whole", () => {
    // The frame skip must not drop it: it carries no `usage` marker.
    const finish =
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'
    expect(cleanEndFault(ended("anthropic", SSE, delta + finish), SSE)).toBeNull()
  })

  test("a Chat finish_reason with JSON whitespace around its colon is not skipped", () => {
    // PR #747 review: the frame skip matched only compact JSON, so this finish was never read.
    const finish = 'data: {"choices":[{"index":0,"delta":{},"finish_reason" :\t"stop"}]}\n\n'
    const facts = ended("openai-chat", SSE, chatDelta(0) + finish)
    expect(facts.finishStated).toBe(true)
    expect(cleanEndFault(facts, SSE)).toBeNull()
  })

  test("a Chat stream that finished one of two started choices was truncated", () => {
    // PR #747 review: one finish must not waive `[DONE]` for a choice still mid-answer.
    const finish0 = 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
    const body = chatDelta(0) + chatDelta(1) + finish0
    expect(cleanEndFault(ended("openai-chat", SSE, body), SSE)).toBe("truncated")
    const finish1 = 'data: {"choices":[{"index":1,"delta":{},"finish_reason":"stop"}]}\n\n'
    expect(cleanEndFault(ended("openai-chat", SSE, body + finish1), SSE)).toBeNull()
  })

  test("a stream cut inside a UTF-8 sequence of its last line was truncated", () => {
    // PR #747 review: the cut read as a `decode` loss, which tells nothing, not as a cut.
    const cut = new TextEncoder().encode('data: {"type":"content_block_delta","delta":{"text":"é')
    const observer = createResponseObserver({
      dialect: "anthropic",
      operation: "messages",
      contentType: SSE,
      maximumObservationBytes: 1024,
    })
    observer.observe(new TextEncoder().encode(delta))
    observer.observe(cut.subarray(0, cut.length - 1))
    expect(cleanEndFault(observer.finish(), SSE)).toBe("truncated")
  })

  test("a body with no bytes at all answered nothing, whatever it said it was", () => {
    expect(cleanEndFault(ended("anthropic", JSON_TYPE, ""), JSON_TYPE)).toBe("non-answer")
    expect(cleanEndFault(ended("openai-chat", "text/plain", ""), "text/plain")).toBe("non-answer")
    expect(cleanEndFault(ended("anthropic", SSE, ""), SSE)).toBe("truncated")
  })

  test("a frame lost mid-stream may have been the ending: nothing is told", () => {
    const big = `data: {"type":"message_delta","pad":"${"x".repeat(200)}"\n\n`
    expect(cleanEndFault(ended("anthropic", SSE, delta + big, 64), SSE)).toBeNull()
  })

  test("an over-cap JSON body cut inside its object was truncated; a whole one is not", () => {
    const whole = JSON.stringify({ choices: [{ message: { content: "y".repeat(400) } }] })
    expect(cleanEndFault(ended("openai-chat", JSON_TYPE, whole, 64), JSON_TYPE)).toBeNull()
    const cut = whole.slice(0, 300)
    expect(cleanEndFault(ended("openai-chat", JSON_TYPE, cut, 64), JSON_TYPE)).toBe("truncated")
  })

  test("a body with no content-type is not judged", () => {
    expect(cleanEndFault(ended("openai-chat", "", "OK"), null)).toBeNull()
  })

  test("an explicit error frame keeps its own verdict", () => {
    const error = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n'
    expect(cleanEndFault(ended("anthropic", SSE, delta + error), SSE)).toBeNull()
  })
})

describe("the relay terminal's clean end", () => {
  test("judges the body only for an inference response", () => {
    const facts = ended("anthropic", SSE, delta)
    expect(createRelayTerminal().finish(facts).outcome).toBe("success")
    expect(createRelayTerminal({ contentType: SSE }).finish(facts)).toMatchObject({
      outcome: "upstream_error",
      errorClass: "upstream_incomplete",
      failure: null,
      recovery: "uncertain",
    })
  })

  test("never rewrites a verdict an error already gave", () => {
    const terminal = createRelayTerminal({ contentType: SSE })
    terminal.error(new Error("connection reset"))
    expect(terminal.finish(ended("anthropic", SSE, delta)).errorClass).toBe("upstream_error")
  })
})
