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

/** The stop reason and the last count, in either order and either together or apart. */
const ENDINGS = [
  ["the count after the reason", [delta("max_tokens", 1), delta(undefined, 9)]],
  ["the count before the reason", [delta(undefined, 1), delta("max_tokens", 9)]],
  ["both stated twice", [delta("max_tokens", 9), delta("max_tokens", 9)]],
] as const

describe.each(ENDINGS)("several message_delta events are one ending: %s", (_, deltas) => {
  for (const end of ["message_stop", "flush"] as const) {
    test(`openai-chat, at ${end}: one finish, with the stated reason and the last count`, () => {
      const stream = translator("openai-chat")
      expect(deltas.flatMap((frame) => [...stream.push(frame)])).toEqual([])
      const [finish, usage, ...rest] = decoded(end === "flush" ? stream.flush() : stream.push(stop))
      expect(finish.choices[0].finish_reason).toBe("length")
      expect(usage.usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 9 })
      expect(rest).toEqual(["[DONE]"])
      expect(stream.flush()).toEqual([])
    })

    test(`openai-responses, at ${end}: one terminal response, with the same`, () => {
      const stream = translator("openai-responses")
      expect(deltas.flatMap((frame) => [...stream.push(frame)])).toEqual([])
      const events = decoded(end === "flush" ? stream.flush() : stream.push(stop))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "response.incomplete",
        response: {
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 3, output_tokens: 9 },
        },
      })
      expect(stream.flush()).toEqual([])
    })
  }
})

test("text after a call with no arguments is not held back to the end", () => {
  const stream = translator("openai-responses")
  const block = { type: "tool_use", id: "a", name: "now", input: {} }
  stream.push(anthropicFrame("content_block_start", { index: 0, content_block: block }))
  stream.push(anthropicFrame("content_block_stop", { index: 0 }))
  const next = { index: 1, content_block: { type: "text", text: "Done." } }
  const types = decoded(stream.push(anthropicFrame("content_block_start", next))).map(
    (event) => event.type,
  )
  expect(types).toContain("response.function_call_arguments.done")
  expect(types).toContain("response.output_text.delta")
})

test("an error after the stop reason is the ending, never a finish that reads as an answer", () => {
  const error = anthropicFrame("error", { error: { type: "overloaded_error", message: "busy" } })
  const chat = translator("openai-chat")
  chat.push(delta("max_tokens", 9))
  const said = decoded(chat.push(error))
  expect(said[0].error.message).toBe("busy")
  expect(said.at(-1)).toBe("[DONE]")
  expect(chat.push(stop)).toEqual([])

  const responses = translator("openai-responses")
  responses.push(delta("end_turn", 9))
  expect(decoded(responses.push(error)).map((event) => event.type)).toEqual(["response.failed"])
  expect(responses.push(stop)).toEqual([])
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
