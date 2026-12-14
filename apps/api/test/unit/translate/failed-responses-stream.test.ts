import { describe, expect, test } from "bun:test"
import { openAiResponsesToAnthropicStream } from "../../../src/services/translate"
import { openAiResponsesToOpenAiChatStream as make } from "../../../src/services/translate/openai-responses-to-openai-chat/stream"
import { isTruncationOnly } from "./fixtures"

for (const kind of ["response.failed", "error"] as const) {
  test(`${kind} closes failed Chat protocol once with error, conservative finish and sentinel`, () => {
    const stream = make({ created: 0 })
    stream.push({
      event: "response.created",
      data: JSON.stringify({
        type: "response.created",
        response: { id: "fixture", model: "fixture" },
      }),
    })
    const text = stream.push({
      event: "response.output_text.delta",
      data: JSON.stringify({ type: "response.output_text.delta", delta: "partial" }),
    })
    expect(text).toHaveLength(1)
    const error = { type: "provider_failure", message: "failed" }
    const frames = stream.push({
      event: kind,
      data: JSON.stringify(
        kind === "error" ? { type: kind, error } : { type: kind, response: { error } },
      ),
    })
    expect(frames).toHaveLength(3)
    const first: { error?: unknown } = JSON.parse(frames[0]?.data ?? "null")
    expect(first.error).toBeDefined()
    const terminal: { choices: { delta: Record<string, unknown>; finish_reason: string }[] } =
      JSON.parse(frames[1]?.data ?? "null")
    expect(terminal.choices[0]?.finish_reason).toBe("stop")
    expect(terminal.choices[0]?.delta).toEqual({})
    expect(frames[2]?.data).toBe("[DONE]")
    expect(stream.flush()).toEqual([])
    expect(
      stream.push({
        event: "response.completed",
        data: JSON.stringify({ type: "response.completed" }),
      }),
    ).toEqual([])
  })
}
test("EOF without stated terminal failure does not fabricate a finish", () => {
  const stream = make({ created: 0 })
  stream.push({
    event: "response.output_text.delta",
    data: JSON.stringify({ type: "response.output_text.delta", delta: "partial" }),
  })
  expect(isTruncationOnly(stream.flush())).toBe(true)
})

/**
 * An upstream failure inside a stream the client is already reading has no status line left to
 * carry it, so the error event's `type` is the whole signal. Prod 2026-12-14: 123
 * `server_is_overloaded` in 200 streams reached Claude Code as `api_error`, which it reports,
 * where `overloaded_error` is the one it waits out and retries.
 */
describe("an in-stream upstream failure keeps its kind toward an Anthropic client", () => {
  const OVERLOADED = "Our servers are currently overloaded. Please try again later."
  const errorType = (tail: Record<string, unknown>): string => {
    const stream = openAiResponsesToAnthropicStream({ model: "m" })
    const frame = (payload: Record<string, unknown>) =>
      stream.push({ event: String(payload.type), data: JSON.stringify(payload) })
    frame({ type: "response.created", response: { id: "r", model: "m" } })
    frame({ type: "response.output_text.delta", item_id: "i", output_index: 0, delta: "partial" })
    const last = frame(tail).at(-1)
    expect(last?.event).toBe("error")
    return (JSON.parse(last?.data ?? "null") as { error: { type: string } }).error.type
  }

  test.each([
    [
      "a coded response.failed",
      {
        type: "response.failed",
        response: { error: { code: "server_is_overloaded", message: "Try again." } },
      },
    ],
    ["a flat error event", { type: "error", code: "server_is_overloaded", message: "Try again." }],
    [
      "the sentence with no code",
      { type: "response.failed", response: { error: { message: OVERLOADED } } },
    ],
  ] as const)("an overload is overloaded_error: %s", (_shape, tail) => {
    expect(errorType(tail)).toBe("overloaded_error")
  })

  test("a rate limit is rate_limit_error", () => {
    const error = { code: "rate_limit_exceeded", message: "Rate limit reached" }
    expect(errorType({ type: "response.failed", response: { error } })).toBe("rate_limit_error")
  })

  test("anything else is still api_error", () => {
    const error = { code: "server_error", message: "boom" }
    expect(errorType({ type: "response.failed", response: { error } })).toBe("api_error")
  })
})
