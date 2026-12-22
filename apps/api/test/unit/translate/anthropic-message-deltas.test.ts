import { describe, expect, test } from "bun:test"
import { type SseEvent, translationPair } from "../../../src/services/translate"
import { anthropicFrame, isTruncationOnly } from "./fixtures"

/** Anthropic documents "one or more `message_delta` events", their usage cumulative. */

const CONTEXT = { created: 1, model: "m", fallbackId: "req-1", includeUsage: true }

const start = anthropicFrame("message_start", {
  message: { id: "m", model: "up", usage: { input_tokens: 3, output_tokens: 1 } },
})
const delta = (stop_reason: string | undefined, output_tokens: number) =>
  anthropicFrame("message_delta", { delta: { stop_reason }, usage: { output_tokens } })
const stop = anthropicFrame("message_stop")

function translator(ingress: "openai-chat" | "openai-responses") {
  const pair = translationPair(ingress, "anthropic")
  if (pair === null) throw new Error("missing pair")
  const stream = pair.stream(CONTEXT)
  stream.push(start)
  return stream
}

const decoded = (events: readonly SseEvent[]) =>
  events.map((event) => (event.data === "[DONE]" ? "[DONE]" : JSON.parse(event.data)))

describe("several message_delta events are one ending", () => {
  test("openai-chat: one finish, with the stated reason and the last count", () => {
    const stream = translator("openai-chat")
    expect(stream.push(delta(undefined, 1))).toEqual([])
    const [finish, usage, ...rest] = decoded(stream.push(delta("max_tokens", 9)))
    expect(finish.choices[0].finish_reason).toBe("length")
    expect(usage.usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 9 })
    expect(rest).toEqual([])
    expect(stream.push(delta("max_tokens", 9))).toEqual([])
    expect(decoded(stream.push(stop))).toEqual(["[DONE]"])
    expect(stream.flush()).toEqual([])
  })

  test("openai-responses: one terminal response, with the stated reason and the last count", () => {
    const stream = translator("openai-responses")
    expect(stream.push(delta(undefined, 1))).toEqual([])
    const events = decoded(stream.push(delta("max_tokens", 9)))
    expect(events.at(-1)).toMatchObject({
      type: "response.incomplete",
      response: {
        incomplete_details: { reason: "max_output_tokens" },
        usage: { input_tokens: 3, output_tokens: 9 },
      },
    })
    expect(stream.push(stop)).toEqual([])
    expect(stream.flush()).toEqual([])
  })
})

describe("an ending that never states a reason still ends, and a cut stream never does", () => {
  for (const [ingress, terminal] of [
    ["openai-chat", '"finish_reason":"stop"'],
    ["openai-responses", '"type":"response.completed"'],
  ] as const) {
    test(`${ingress}: at message_stop, or at a clean end without one`, () => {
      for (const end of ["message_stop", "flush"] as const) {
        const stream = translator(ingress)
        expect(stream.push(delta(undefined, 4))).toEqual([])
        const events = end === "flush" ? stream.flush() : stream.push(stop)
        const text = events.map((event) => event.data).join("\n")
        expect(text).toContain(terminal)
        expect(text).toContain(
          ingress === "openai-chat" ? '"completion_tokens":4' : '"output_tokens":4',
        )
        expect(stream.truncated?.()).toBe(false)
      }
    })

    test(`${ingress}: no message_delta at all is a truncation`, () => {
      expect(isTruncationOnly(translator(ingress).flush())).toBe(true)
    })
  }
})
