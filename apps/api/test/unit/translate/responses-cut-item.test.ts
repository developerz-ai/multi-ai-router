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
type Event = { type: string; output_index?: number; item?: Item; response?: { output: Item[] } }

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
    events,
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

test("a call with text after it was whole, and the text is the cut item", () => {
  const { done, output } = streamed("anthropic", anthropic({ fragments: [], cut: true, text: "D" }))
  expect(done).toMatchObject([
    { type: "function_call", status: "completed", arguments: "{}" },
    { type: "message", status: "incomplete" },
  ])
  expect(output).toEqual(done)
})

/** One fragment of the parallel call at `index`, which every Chat fragment of it repeats. */
const part = (index: number, args: string) =>
  openAiChatChunk({
    tool_calls: [{ index, id: `c${index}`, function: { name: "rm", arguments: args } }],
  })
const cutChat = openAiChatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })

// Chat may go back to an earlier call, so the order they opened in does not say which one was cut.
describe("parallel calls are judged by their own arguments", () => {
  test.each([
    ["the first, after the second was whole", ["{", '{"b":1}', '"a'], ["incomplete", "completed"]],
    ["the first, with the second barely open", ["{", "", '"a'], ["incomplete", "incomplete"]],
    ["the second, after the first was whole", ['{"a":1}', '{"b'], ["completed", "incomplete"]],
    ["both, neither having begun", ["", ""], ["incomplete", "incomplete"]],
    ["neither", ['{"a":1}', '{"b":1} '], ["completed", "completed"]],
    ["both, on a number that could go on", ["12", "[1"], ["incomplete", "incomplete"]],
  ] as const)("cut: %s", (_, fragments, statuses) => {
    const sent = fragments.map((args, at) => part(at % 2, args))
    const { events, types, done, output } = streamed("openai-chat", [...sent, cutChat])
    expect(done.map((item) => item.status)).toEqual([...statuses])
    expect(output).toEqual(done)
    const whole = done.flatMap((item, at) => (item.status === "completed" ? [at] : []))
    expect(
      events
        .filter((event) => event.type === "response.function_call_arguments.done")
        .map((event) => event.output_index),
    ).toEqual(whole)
    expect(types.at(-1)).toBe("response.incomplete")

    const tool_calls = done.map((item) => ({ function: { name: "rm", arguments: item.arguments } }))
    const choices = [{ index: 0, message: { tool_calls }, finish_reason: "length" }]
    const body = translationPair("openai-responses", "openai-chat")?.response(
      { id: "m", choices },
      CONTEXT,
    ).body
    expect(body).toMatchObject({ output: statuses.map((status) => ({ status })) })
  })

  test("text is the cut item when it came last, and whole when a call followed it", () => {
    const text = openAiChatChunk({ content: "Now I" })
    const statuses = (frames: readonly SseFrame[]) =>
      streamed("openai-chat", [...frames, cutChat]).done.map((item) => [item.type, item.status])
    const call = ["function_call", "completed"]
    expect(statuses([part(0, '{"a":1}'), text])).toEqual([call, ["message", "incomplete"]])
    expect(statuses([part(0, '{"a":1}'), text, part(1, "{")])).toEqual([
      call,
      ["message", "completed"],
      ["function_call", "incomplete"],
    ])

    const body = (message: object) =>
      translationPair("openai-responses", "openai-chat")?.response(
        { id: "m", choices: [{ index: 0, message, finish_reason: "length" }] },
        CONTEXT,
      ).body
    const tool_calls = [{ id: "a", function: { name: "rm", arguments: "{" } }]
    expect(body({ content: "Now I" })).toMatchObject({ output: [{ status: "incomplete" }] })
    expect(body({ content: "Now I", tool_calls })).toMatchObject({
      output: [{ status: "completed" }, { status: "incomplete" }],
    })
  })
})

/** Anthropic's blocks, whole in a body and one event pair each in a stream. */
describe("an anthropic answer is cut in its last block, kept or not", () => {
  const blank = { type: "tool_use", id: "a", name: "rm", input: {} }
  const filled = { ...blank, input: { path: "/tmp" } }
  const text = (said: string) => ({ type: "text", text: said })

  test.each([
    ["a call with no arguments, then an empty text", [blank, text("")], ["completed"]],
    ["a call with arguments, then an empty text", [filled, text("")], ["completed"]],
    ["text, then an empty text", [text("hi"), text("")], ["completed"]],
    ["two calls with no arguments", [blank, blank], ["completed", "incomplete"]],
    ["a call, then text", [blank, text("hi")], ["completed", "incomplete"]],
  ] as const)("%s", (_, content, statuses) => {
    const { output } = streamed("anthropic", [
      ...content.flatMap((content_block, index) => [
        anthropicFrame("content_block_start", { index, content_block }),
        anthropicFrame("content_block_stop", { index }),
      ]),
      anthropicFrame("message_delta", { delta: { stop_reason: "max_tokens" } }),
      anthropicFrame("message_stop"),
    ])
    expect(output.map((item) => item.status)).toEqual([...statuses])

    const body = translationPair("openai-responses", "anthropic")?.response(
      { id: "m", content, stop_reason: "max_tokens" },
      CONTEXT,
    ).body as { output: Item[] }
    expect(body.output.map((item) => item.status)).toEqual([...statuses])
    expect(body.output.map((item) => item.arguments)).toEqual(output.map((item) => item.arguments))
  })

  // The API has parsed what it could of a cut call's input, so an object there proves nothing.
  test("a body's last call is cut whatever input it states", () => {
    const { body } = translationPair("openai-responses", "anthropic")?.response(
      { id: "m", content: [filled, filled], stop_reason: "max_tokens" },
      CONTEXT,
    ) ?? { body: null }
    expect(body).toMatchObject({ output: [{ status: "completed" }, { status: "incomplete" }] })
  })
})

test("an answer that was not cut completes every item of its body", () => {
  const call = { id: "a", name: "rm" }
  const whole = { status: "completed", arguments: "{}" }
  const anthropicBody = translationPair("openai-responses", "anthropic")?.response(
    { id: "m", content: [{ ...call, type: "tool_use", input: {} }], stop_reason: "tool_use" },
    CONTEXT,
  ).body
  expect(anthropicBody).toMatchObject({ output: [whole] })
  const message = { tool_calls: [{ id: "a", function: { name: "rm", arguments: "" } }] }
  const chatBody = translationPair("openai-responses", "openai-chat")?.response(
    { id: "m", choices: [{ index: 0, message, finish_reason: "tool_calls" }] },
    CONTEXT,
  ).body
  expect(chatBody).toMatchObject({ output: [whole] })
})
