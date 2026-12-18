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
