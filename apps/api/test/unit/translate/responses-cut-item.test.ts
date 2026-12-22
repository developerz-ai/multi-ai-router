import { describe, expect, test } from "bun:test"
import { type SseFrame, translationPair } from "../../../src/services/translate"
import { anthropicFrame, openAiChatChunk, openAiChatFrame } from "./fixtures"

/**
 * A Responses client runs a call when its item is done, so the item a token limit cut must say so:
 * `output_item.done` with `status: "incomplete"`, no `function_call_arguments.done` (the arguments
 * were never final), and the same item in the `response.incomplete` body. Codex reads the cut items
 * of that body by their status.
 */

const CONTEXT = { created: 1, model: "m", fallbackId: "req-1" }

type Item = { type: string; status: string; arguments?: string }
type Event = { type: string; item?: Item; response?: { output: Item[] } }

/** One call and what follows it: the argument fragments, then text when any. */
interface Answer {
  readonly fragments: readonly string[]
  readonly cut: boolean
  readonly text?: string
}

const anthropic = ({ fragments, cut, text }: Answer): SseFrame[] => [
  anthropicFrame("message_start", { message: { id: "r", model: "m" } }),
  anthropicFrame("content_block_start", {
    index: 0,
    content_block: { type: "tool_use", id: "a", name: "rm", input: {} },
  }),
  ...fragments.map((partial_json) =>
    anthropicFrame("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json },
    }),
  ),
  anthropicFrame("content_block_stop", { index: 0 }),
  ...(text === undefined
    ? []
    : [
        anthropicFrame("content_block_start", { index: 1, content_block: { type: "text", text } }),
        anthropicFrame("content_block_stop", { index: 1 }),
      ]),
  anthropicFrame("message_delta", { delta: { stop_reason: cut ? "max_tokens" : "tool_use" } }),
  anthropicFrame("message_stop"),
]

const chat = ({ fragments, cut }: Answer): SseFrame[] => [
  openAiChatChunk({ tool_calls: [{ index: 0, id: "a", function: { name: "rm", arguments: "" } }] }),
  ...fragments.map((part) =>
    openAiChatChunk({ tool_calls: [{ index: 0, function: { arguments: part } }] }),
  ),
  openAiChatFrame({
    choices: [{ index: 0, delta: {}, finish_reason: cut ? "length" : "tool_calls" }],
  }),
]

function streamed(upstream: "anthropic" | "openai-chat", frames: readonly SseFrame[]) {
  const stream = translationPair("openai-responses", upstream)?.stream(CONTEXT)
  const sent = [...frames.flatMap((frame) => stream?.push(frame) ?? []), ...(stream?.flush() ?? [])]
  const events = sent.map((event) => JSON.parse(event.data) as Event)
  return {
    types: events.map((event) => event.type),
    done: events.flatMap((event) =>
      event.type === "response.output_item.done" && event.item !== undefined ? [event.item] : [],
    ),
    output: events.at(-1)?.response?.output ?? [],
  }
}

describe.each([
  ["anthropic", anthropic],
  ["openai-chat", chat],
] as const)("%s upstream, openai-responses client", (upstream, frames) => {
  test.each([
    ["before its first argument", [], ""],
    ["after a blank argument fragment", [" "], " "],
    ["inside its arguments", ['{"path":"/tm'], '{"path":"/tm'],
  ] as const)("a call cut %s is an incomplete item", (_, fragments, args) => {
    const { types, done, output } = streamed(upstream, frames({ fragments, cut: true }))
    expect(done).toMatchObject([{ type: "function_call", status: "incomplete", arguments: args }])
    expect(output).toEqual(done)
    expect(types).not.toContain("response.function_call_arguments.done")
    expect(types.at(-1)).toBe("response.incomplete")
  })

  test.each([
    ["no arguments", []],
    ["a blank fragment", [" "]],
  ] as const)("a finished call with %s is a completed item that parses", (_, fragments) => {
    const { types, done, output } = streamed(upstream, frames({ fragments, cut: false }))
    expect(done).toMatchObject([{ type: "function_call", status: "completed" }])
    expect(JSON.parse(done[0]?.arguments ?? "")).toEqual({})
    expect(output).toEqual(done)
    expect(types).toContain("response.function_call_arguments.done")
    expect(types.at(-1)).toBe("response.completed")
  })
})

test("only the last item is the cut one: a call with text after it was whole", () => {
  const { done, output } = streamed("anthropic", anthropic({ fragments: [], cut: true, text: "D" }))
  expect(done).toMatchObject([
    { type: "function_call", status: "completed", arguments: "{}" },
    { type: "message", status: "incomplete" },
  ])
  expect(output).toEqual(done)
})

test("of parallel calls held for one another, only the last was cut", () => {
  const call = (index: number, args: string) =>
    openAiChatChunk({
      tool_calls: [{ index, id: `c${index}`, function: { name: "rm", arguments: args } }],
    })
  const { done, output } = streamed("openai-chat", [
    call(0, ""),
    call(1, ""),
    call(2, '{"path'),
    openAiChatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }),
  ])
  expect(done).toMatchObject([
    { status: "completed", arguments: "{}" },
    { status: "completed", arguments: "{}" },
    { status: "incomplete", arguments: '{"path' },
  ])
  expect(output).toEqual(done)
})

test("the non-streaming body says the same", () => {
  const input = { type: "tool_use", id: "a", name: "rm", input: {} }
  const fromAnthropic = (stop_reason: string, content: readonly object[]) =>
    translationPair("openai-responses", "anthropic")?.response(
      { id: "m", content, stop_reason },
      CONTEXT,
    ).body
  const call = { id: "a", function: { name: "rm", arguments: "" } }
  const fromChat = (finish_reason: string) =>
    translationPair("openai-responses", "openai-chat")?.response(
      { id: "m", choices: [{ index: 0, message: { tool_calls: [call, call] }, finish_reason }] },
      CONTEXT,
    ).body

  const whole = { status: "completed", arguments: "{}" }
  const cut = { status: "incomplete", arguments: "" }
  expect(fromAnthropic("max_tokens", [input, input])).toMatchObject({ output: [whole, cut] })
  expect(fromAnthropic("tool_use", [input, input])).toMatchObject({ output: [whole, whole] })
  expect(fromChat("length")).toMatchObject({ output: [whole, cut] })
  expect(fromChat("tool_calls")).toMatchObject({ output: [whole, whole] })
})
