import { describe, expect, test } from "bun:test"
import type { Dialect } from "@multi-ai-router/core"
import { type SseFrame, translationPair } from "../../../src/services/translate"
import { parseExactJson } from "../../../src/services/translate/shared/exact-json"
import { jsonObjectFromText } from "../../../src/services/translate/shared/forced-tool-coercion"
import {
  anthropicFrame,
  openAiChatChunk,
  openAiChatFrame,
  responsesBodyWire,
  responsesFrame,
} from "./fixtures"

/** The arguments an upstream wrote are the ones its client can parse and act on. */

const CONTEXT = { created: 1, model: "m", fallbackId: "req-1" }

function pairOf(ingress: Dialect, egress: Dialect) {
  const pair = translationPair(ingress, egress)
  if (pair === null) throw new Error("missing pair")
  return pair
}

/** Every payload the client is sent, `[DONE]` left out. */
function streamed(ingress: Dialect, egress: Dialect, frames: readonly SseFrame[]) {
  const stream = pairOf(ingress, egress).stream(CONTEXT)
  return [...frames.flatMap((frame) => stream.push(frame)), ...stream.flush()]
    .filter((event) => event.data !== "[DONE]")
    .map((event) => event.data)
}

const chatCall = (fn: object) => ({ index: 0, id: "call_1", type: "function", function: fn })
const chatStream = (fn: object) => [
  openAiChatChunk({ tool_calls: [chatCall(fn)] }),
  openAiChatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
]
const chatBody = (fn: object) => ({
  id: "c",
  choices: [{ index: 0, message: { tool_calls: [chatCall(fn)] }, finish_reason: "tool_calls" }],
})

describe("a no-argument call is `{}`, which is JSON, and never an empty string", () => {
  test.each([
    ["absent", { name: "now" }],
    ["null", { name: "now", arguments: null }],
    ["blank", { name: "now", arguments: "" }],
  ])("openai-chat upstream, openai-responses client, arguments %s", (_, fn) => {
    const { body } = pairOf("openai-responses", "openai-chat").response(chatBody(fn), CONTEXT)
    expect((body as { output: unknown[] }).output[0]).toMatchObject({ arguments: "{}" })

    const events = streamed("openai-responses", "openai-chat", chatStream(fn)).map((data) =>
      JSON.parse(data),
    )
    const read = (type: string) => events.filter((event) => event.type === type)
    expect(read("response.function_call_arguments.delta").map((e) => e.delta)).toEqual(["{}"])
    expect(read("response.function_call_arguments.done").map((e) => e.arguments)).toEqual(["{}"])
    expect(read("response.output_item.done").map((e) => e.item.arguments)).toEqual(["{}"])
    expect(read("response.completed")[0].response.output[0].arguments).toBe("{}")
  })

  test("openai-responses upstream, openai-chat client", () => {
    const pair = pairOf("openai-chat", "openai-responses")
    const item = (id: string, args: string) => ({
      type: "function_call",
      id,
      call_id: id,
      name: "now",
      arguments: args,
    })
    const output = [item("a", ""), item("b", '{"x":1}')]
    const { body } = pair.response(responsesBodyWire({ output }), CONTEXT)
    expect(
      (body as ReturnType<typeof chatBody>).choices[0]?.message.tool_calls.map((c) => c.function),
    ).toEqual([
      { name: "now", arguments: "{}" },
      { name: "now", arguments: '{"x":1}' },
    ])

    const calls = streamed("openai-chat", "openai-responses", [
      responsesFrame("response.created", { response: { id: "r" } }),
      ...output.flatMap((done, output_index) => [
        responsesFrame("response.output_item.added", {
          output_index,
          item: { ...done, arguments: "" },
        }),
        responsesFrame("response.output_item.done", { output_index, item: done }),
      ]),
      responsesFrame("response.completed", { response: { status: "completed", output } }),
    ]).flatMap((data) => JSON.parse(data).choices[0].delta.tool_calls ?? [])
    const argumentsOf = (index: number) =>
      calls
        .filter((call) => call.index === index)
        .map((call) => call.function.arguments)
        .join("")
    expect([argumentsOf(0), argumentsOf(1)]).toEqual(["{}", '{"x":1}'])
  })

  // The token limit fell between the call's start and its first argument: `{}` would be a call the
  // model never finished asking for, and a client that acts on it runs the tool with no arguments.
  test("a call the token limit cut is given no arguments, streamed or not", () => {
    const cut = { type: "function_call", id: "a", call_id: "a", name: "rm", arguments: "" }
    const incomplete = {
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [cut],
    }
    for (const type of ["response.incomplete", "response.completed"]) {
      const sent = streamed("openai-chat", "openai-responses", [
        responsesFrame("response.output_item.added", { output_index: 0, item: cut }),
        responsesFrame(type, { response: incomplete }),
      ])
      expect(sent.join()).toContain('"finish_reason":"length"')
      expect(sent.join()).not.toContain('"arguments":"{}"')
    }
    const whole = pairOf("openai-chat", "openai-responses").response(
      responsesBodyWire(incomplete),
      CONTEXT,
    )
    expect(JSON.stringify(whole.body)).toContain('"arguments":""')

    const length = { choices: [{ index: 0, delta: {}, finish_reason: "length" }] }
    const events = streamed("openai-responses", "openai-chat", [
      openAiChatChunk({ tool_calls: [chatCall({ name: "rm", arguments: "" })] }),
      openAiChatFrame(length),
    ])
    expect(events.at(-1)).toContain('"type":"response.incomplete"')
    expect(events.join()).not.toContain('"arguments":"{}"')
    const chat = chatBody({ name: "rm", arguments: "" })
    const { body } = pairOf("openai-responses", "openai-chat").response(
      { ...chat, choices: [{ ...chat.choices[0], finish_reason: "length" }] },
      CONTEXT,
    )
    expect(JSON.stringify(body)).toContain('"arguments":""')
  })

  // A block the limit cut stops exactly as a no-argument one does, so the stop alone settles nothing.
  test.each(["openai-chat", "openai-responses"] as const)(
    "%s client, anthropic upstream: a cut call is given no arguments, a whole one `{}`",
    (ingress) => {
      const block = { type: "tool_use", id: "a", name: "rm", input: {} }
      const answered = (stop_reason: string, after: readonly object[] = []) => {
        const content = [block, ...after]
        const { body } = pairOf(ingress, "anthropic").response(
          { id: "m", model: "up", content, stop_reason },
          CONTEXT,
        )
        const events = streamed(ingress, "anthropic", [
          anthropicFrame("message_start", { message: { id: "m", model: "up" } }),
          ...content.flatMap((content_block, index) => [
            anthropicFrame("content_block_start", { index, content_block }),
            anthropicFrame("content_block_stop", { index }),
          ]),
          anthropicFrame("message_delta", { delta: { stop_reason } }),
          anthropicFrame("message_stop"),
        ]).filter((data) => data !== "[DONE]")
        return { body: JSON.stringify(body), events }
      }
      const cut = answered("max_tokens")
      expect(cut.body).toContain('"arguments":""')
      expect(cut.events.join()).not.toContain('"{}"')

      const whole = answered("tool_use")
      expect(whole.body).toContain('"arguments":"{}"')
      expect(whole.events.join()).toContain('"{}"')

      const spoken = answered("end_turn", [{ type: "text", text: "Done." }])
      expect(spoken.events.join()).toContain('"{}"')
      expect(spoken.events.join()).toContain("Done.")
    },
  )

  // Not a tool input at all, so not ours to repair: the client sees what its upstream sent.
  test.each([[[1]], [false], [0]])("an input of %j is forwarded, not made `{}`", (input) => {
    const block = { type: "tool_use", id: "a", name: "rm", input }
    const written = JSON.stringify(input)
    for (const ingress of ["openai-chat", "openai-responses"] as const) {
      const { body } = pairOf(ingress, "anthropic").response(
        { id: "m", content: [block], stop_reason: "tool_use" },
        CONTEXT,
      )
      expect(JSON.stringify(body)).toContain(`"arguments":"${written}"`)
      const sent = streamed(ingress, "anthropic", [
        anthropicFrame("content_block_start", { index: 0, content_block: block }),
        anthropicFrame("content_block_stop", { index: 0 }),
        anthropicFrame("message_delta", { delta: { stop_reason: "tool_use" } }),
        anthropicFrame("message_stop"),
      ])
      expect(sent.join()).toContain(`"${written}"`)
      expect(sent.join()).not.toContain('{}"')
    }
  })

  test("a call the upstream failed on is given no arguments", () => {
    const sent = streamed("openai-responses", "openai-chat", [
      openAiChatChunk({ tool_calls: [chatCall({ name: "now" })] }),
      openAiChatFrame({ error: { message: "boom" } }),
    ])
    expect(sent.join("\n")).not.toContain("function_call_arguments")
  })
})

// Mistral's published schema: `FunctionCall.arguments` is an object or a string.
describe("arguments an openai-chat upstream states as an object are kept", () => {
  const fn = { name: "delete_file", arguments: { path: "/tmp/x" } }
  test("anthropic client", () => {
    const { body } = pairOf("anthropic", "openai-chat").response(chatBody(fn), CONTEXT)
    expect((body as { content: unknown[] }).content[0]).toMatchObject({ input: fn.arguments })
    const sent = streamed("anthropic", "openai-chat", chatStream(fn)).map((data) =>
      JSON.parse(data),
    )
    expect(sent.map((event) => event.delta?.partial_json ?? "").join("")).toBe('{"path":"/tmp/x"}')
  })

  test("openai-responses client", () => {
    const { body } = pairOf("openai-responses", "openai-chat").response(chatBody(fn), CONTEXT)
    expect((body as { output: unknown[] }).output[0]).toMatchObject({
      arguments: '{"path":"/tmp/x"}',
    })
  })
})

test("a call whose only argument text is blank still ends as `{}`, streamed or not", () => {
  const call = { type: "function_call", id: "a", call_id: "a", name: "now", arguments: " " }
  const frames = [
    responsesFrame("response.output_item.added", { output_index: 0, item: call }),
    responsesFrame("response.completed", { response: { status: "completed" } }),
  ]
  const sent = streamed("openai-chat", "openai-responses", frames).flatMap(
    (data) => JSON.parse(data).choices[0]?.delta.tool_calls ?? [],
  )
  expect(JSON.parse(sent.map((part) => part.function.arguments).join(""))).toEqual({})

  const whole = responsesBodyWire({ output: [call] })
  const { body } = pairOf("openai-chat", "openai-responses").response(whole, CONTEXT)
  expect(JSON.stringify(body)).toContain('"arguments":"{}"')
})

test("from an anthropic upstream too, and an empty string on the start states nothing", () => {
  for (const [input, partial_json] of [
    [{}, " "],
    ["", ""],
  ]) {
    const sent = streamed("openai-chat", "anthropic", [
      anthropicFrame("content_block_start", {
        index: 0,
        content_block: { type: "tool_use", id: "a", name: "now", input },
      }),
      anthropicFrame("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json },
      }),
      anthropicFrame("content_block_stop", { index: 0 }),
      anthropicFrame("message_delta", { delta: { stop_reason: "tool_use" } }),
      anthropicFrame("message_stop"),
    ])
      .filter((data) => data !== "[DONE]")
      .flatMap((data) => JSON.parse(data).choices[0]?.delta.tool_calls ?? [])
    expect(JSON.parse(sent.map((part) => part.function.arguments).join(""))).toEqual({})
  }
})

describe("integers past 2^53 keep every digit", () => {
  const ID = "1234567890123456789"

  test("stated as an object on a streamed call's first frame", () => {
    const start = `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"ban","input":{"id":${ID}}}}`
    const sent = streamed("openai-chat", "anthropic", [
      { event: "content_block_start", data: start },
      { event: "content_block_stop", data: '{"type":"content_block_stop","index":0}' },
    ])
    expect(sent.join("")).toContain(`{\\"id\\":${ID}}`)
  })

  test("in an answer the router turns into the forced call", () => {
    expect(JSON.stringify(jsonObjectFromText(`{"id":${ID}}`))).toBe(`{"id":${ID}}`)
  })

  test.each([
    `{"id":${ID}}`,
    `{"id": -${ID}}`,
    `[1,${ID},{"a":[${ID}]}]`,
    '{"id":9007199254740993}',
  ])("parseExactJson: %s", (text) => {
    expect(JSON.stringify(parseExactJson(text))).toBe(text.replaceAll(" ", ""))
  })

  test("whole numbers written with a fraction or an exponent are kept too", () => {
    for (const written of ["9007199254740993e0", "9007199254740993.0", `-${ID}E2`, `${ID}.5`])
      expect(JSON.stringify(parseExactJson(`{"id":${written}}`))).toBe(`{"id":${written}}`)
  })

  // No run of 16 digits: the point stands among them.
  test.each([
    "9.007199254740993e15",
    "-90071992547409.93E+2",
    "0.9007199254740993e16",
    "123456789012345.6789e4",
  ])("and so is %s", (written) => {
    for (const text of [`{"id":${written}}`, `[1,${written}]`, `{"a":[{"id":${written}}]}`])
      expect(JSON.stringify(parseExactJson(text))).toBe(text)
    const quoted = JSON.stringify({ text: `{"id":${written}}`, near: 0.30000000000000004 })
    expect(JSON.stringify(parseExactJson(quoted))).toBe(quoted)
  })

  test("after any key, however it is spelled, and never inside a string", () => {
    const keys = ["", "id", "a\\", "a\\\\", '"', 'a"', '\\"', "a\n", "é", "1234567890123456"]
    for (const key of keys.map((value) => JSON.stringify(value)))
      for (const space of ["", " ", "\n\t"]) {
        const text = `{${key}${space}:${space}${ID}}`
        expect(JSON.stringify(parseExactJson(text))).toBe(`{${key}:${ID}}`)
        const quoted = JSON.stringify({ text })
        expect(JSON.stringify(parseExactJson(quoted))).toBe(quoted)
      }
  })

  test("every other value parses as JSON.parse reads it", () => {
    for (const text of [
      `{"id":"${ID}","text":"[ ${ID}, x","n":[0.1234567890123456789,1e30,12.50]}`,
      `{"safe":9007199254740991,"fraction":4503599627370497.5,"nested":{"${ID}":null}}`,
      `"${ID}"`,
    ])
      expect(parseExactJson(text)).toEqual(JSON.parse(text))
    expect(() => parseExactJson(`{"id":${ID}`)).toThrow(SyntaxError)
  })

  test("beside one, every other value still parses as JSON.parse reads it", () => {
    const rest = `"a":${ID},"a":-0,"b":1.0,"c":1e3,"s":"${ID}","q":"\\"[ ${ID}"`
    const parsed = parseExactJson(`{"id":${ID},${rest}}`) as Record<string, unknown>

    expect({ ...parsed, id: null }).toStrictEqual({ ...JSON.parse(`{${rest}}`), id: null })
    expect(JSON.stringify(parsed)).toStartWith(`{"id":${ID},`)
  })

  test("in an openai-chat answer read by an anthropic client", () => {
    const { body } = pairOf("anthropic", "openai-chat").response(
      chatBody({ name: "ban_user", arguments: `{"user_id":${ID}}` }),
      CONTEXT,
    )
    expect(JSON.stringify(body)).toContain(`"input":{"user_id":${ID}}`)
  })

  test("in an openai-chat transcript sent to an anthropic upstream", () => {
    const messages = [
      { role: "user", content: "ban them" },
      {
        role: "assistant",
        tool_calls: [
          { id: "c", type: "function", function: { name: "ban", arguments: `{"user_id":${ID}}` } },
        ],
      },
      { role: "tool", tool_call_id: "c", content: "done" },
    ]
    const sent = pairOf("openai-chat", "anthropic").request({ model: "m", messages }, CONTEXT)
    expect(JSON.stringify(sent)).toContain(`"input":{"user_id":${ID}}`)
  })
})
