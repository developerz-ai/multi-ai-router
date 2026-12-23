import { describe, expect, test } from "bun:test"
import { createTranslatedRequestBody } from "../../../src/services/dataplane/translate-body"
import {
  type SseEvent,
  type TranslationContext,
  translationPair,
} from "../../../src/services/translate"
import { STRUCTURED_OUTPUT_TOOL } from "../../../src/services/translate/shared/structured-output-anthropic"
import { anthropicFrame } from "./fixtures"

/**
 * A `response_format` answer streamed from an Anthropic upstream: `delta.content` is what the
 * caller hands to `JSON.parse`, so it carries the call's JSON alone, as the non-streamed body does.
 */

const CONTEXT: TranslationContext = {
  created: 1,
  model: "claude-opus-5-5",
  fallbackId: "req-1",
  structuredOutput: true,
}
const PREAMBLE = "Here is the JSON you asked for:"
const JSON_ANSWER = '{"answer":true}'

const text = (value: string, index = 0) =>
  anthropicFrame("content_block_delta", { index, delta: { type: "text_delta", text: value } })
const tool = (index: number, input: unknown = {}) =>
  anthropicFrame("content_block_start", {
    index,
    content_block: { type: "tool_use", id: `toolu_${index}`, name: STRUCTURED_OUTPUT_TOOL, input },
  })
const json = (index: number, partial_json: string) =>
  anthropicFrame("content_block_delta", {
    index,
    delta: { type: "input_json_delta", partial_json },
  })
const stop = (index: number) => anthropicFrame("content_block_stop", { index })
const end = anthropicFrame("message_stop")
const finish = (stop_reason: string) =>
  anthropicFrame("message_delta", { delta: { stop_reason }, usage: { output_tokens: 4 } })

function translator(context: Partial<TranslationContext> = {}) {
  const pair = translationPair("openai-chat", "anthropic")
  if (pair === null) throw new Error("missing pair")
  const stream = pair.stream({ ...CONTEXT, ...context })
  stream.push(anthropicFrame("message_start", { message: { id: "m", model: "up" } }))
  return stream
}

const said = (events: readonly SseEvent[]) =>
  events
    .filter((event) => event.data !== "[DONE]")
    .map((event) => JSON.parse(event.data).choices?.[0]?.delta?.content ?? "")
    .join("")

function whole(content: readonly object[], stop_reason = "tool_use"): unknown {
  const body = translationPair("openai-chat", "anthropic")?.response(
    { id: "m", model: "up", content, stop_reason },
    CONTEXT,
  ).body as { choices: { message: { content: unknown } }[] }
  return body.choices[0]?.message.content
}

describe("a structured-output call streams as its JSON and nothing beside it", () => {
  test("a sentence before the call is dropped, and the JSON still leaves fragment by fragment", () => {
    const stream = translator()
    expect(stream.push(text(PREAMBLE))).toEqual([])
    stream.push(tool(1))
    expect(said(stream.push(json(1, '{"answer":')))).toBe('{"answer":')
    expect(said(stream.push(json(1, "true}")))).toBe("true}")
    expect(said([...stream.push(stop(1)), ...stream.push(finish("tool_use"))])).toBe("")
  })

  test("text after the call is dropped, however long", () => {
    const stream = translator({ maximumPendingBytes: 1024 })
    stream.push(tool(0))
    expect(said(stream.push(json(0, JSON_ANSWER)))).toBe(JSON_ANSWER)
    stream.push(stop(0))
    expect(stream.push(text("Anything else? ".repeat(100), 1))).toEqual([])
  })

  test.each([
    ["a stated input", { answer: true }, JSON_ANSWER],
    ["an empty object", {}, "{}"],
  ])("a call with no fragments answers %s", (_, input, expected) => {
    const stream = translator()
    const events = [tool(0, input), stop(0), finish("tool_use"), end]
    expect(said(events.flatMap((frame) => [...stream.push(frame)]))).toBe(expected)
    expect(whole([{ type: "tool_use", id: "t", name: STRUCTURED_OUTPUT_TOOL, input }])).toBe(
      expected,
    )
  })

  test("a call whose only fragment is blank still answers JSON", () => {
    const stream = translator()
    const events = [tool(0), json(0, " "), stop(0), finish("tool_use"), end]
    expect(JSON.parse(said(events.flatMap((frame) => [...stream.push(frame)])))).toEqual({})
  })

  test("a call cut before its first fragment is no answer, never `{}`", () => {
    const stream = translator()
    const events = [tool(0), stop(0), finish("max_tokens"), end]
    expect(said(events.flatMap((frame) => [...stream.push(frame)]))).toBe("")
    const block = { type: "tool_use", id: "t", name: STRUCTURED_OUTPUT_TOOL, input: {} }
    expect(whole([block], "max_tokens")).toBe("")
  })

  test("of two calls the first is the answer, streamed and not", () => {
    const stream = translator()
    const events = [
      tool(0),
      json(0, JSON_ANSWER),
      stop(0),
      tool(1),
      json(1, '{"answer":false}'),
      stop(1),
    ].flatMap((frame) => stream.push(frame))
    expect(said(events)).toBe(JSON_ANSWER)
    const block = { type: "tool_use", id: "t", name: STRUCTURED_OUTPUT_TOOL }
    expect(
      whole([
        { ...block, input: { answer: true } },
        { ...block, input: { answer: false } },
      ]),
    ).toBe(JSON_ANSWER)
  })
})

describe("what waits, and what never does", () => {
  test("ordinary prose is forwarded fragment by fragment, whatever it opens with", () => {
    const stream = translator({ structuredOutput: false })
    for (const fragment of ["Here", " is", " the", " JSON", "\n", "{", " done"])
      expect(said(stream.push(text(fragment)))).toBe(fragment)
  })

  // Two objects end to end parse as neither, so what the text looks like decides nothing.
  test("JSON written before the call is a preamble like any other", () => {
    const stream = translator()
    const events = [
      text('{"preview":1}'),
      tool(1),
      json(1, JSON_ANSWER),
      stop(1),
      finish("tool_use"),
      end,
    ].flatMap((frame) => [...stream.push(frame)])
    expect(said(events)).toBe(JSON_ANSWER)
  })

  test("an answer given as text, with no call at all, arrives whole at the end", () => {
    const stream = translator()
    expect(stream.push(text('{"answer"'))).toEqual([])
    expect(stream.push(text(":true}"))).toEqual([])
    stream.push(finish("end_turn"))
    expect(said(stream.push(end))).toBe(JSON_ANSWER)
  })

  test("a long run of tiny fragments is read once each", () => {
    const stream = translator({ maximumPendingBytes: 1_048_576 })
    const blank = text(" ")
    const started = performance.now()
    for (let index = 0; index < 100_000; index += 1) stream.push(blank)
    expect(performance.now() - started).toBeLessThan(2_000)
    stream.push(finish("end_turn"))
    expect(said(stream.push(end))).toHaveLength(100_000)
  })

  test("prose from an upstream that never called the tool arrives before the finish", () => {
    const stream = translator()
    expect(stream.push(text("I cannot"))).toEqual([])
    expect(stream.push(text(" do that."))).toEqual([])
    const events = [...stream.push(finish("end_turn")), ...stream.push(end)]
    expect(said(events)).toBe("I cannot do that.")
    expect(events[0]?.data).toContain("I cannot do that.")
    expect(events.at(-2)?.data).toContain('"finish_reason":"stop"')
  })

  test("text past the pending limit is sent, and the rest streams", () => {
    const stream = translator({ maximumPendingBytes: 1024 })
    expect(stream.push(text("a".repeat(1024)))).toEqual([])
    expect(said(stream.push(text("b")))).toBe(`${"a".repeat(1024)}b`)
    expect(said(stream.push(text("c")))).toBe("c")

    stream.push(finish("end_turn"))
    expect(stream.push(end).map((event) => event.data)).toContain("[DONE]")
    expect(stream.translationFailure?.()).toBeNull()

    const bytes = translator({ maximumPendingBytes: 1024 })
    expect(said(bytes.push(text("é".repeat(513))))).toBe("é".repeat(513))
  })

  // The text is on the wire and the call's JSON behind it would parse as neither.
  test("a call after text past the limit ends the stream in an error, and adds nothing", () => {
    const stream = translator({ maximumPendingBytes: 1024 })
    stream.push(text("a".repeat(1025)))
    const events = stream.push(tool(1))
    expect(JSON.parse(events[0]?.data ?? "null").error.code).toBe("translation_pending_overflow")
    expect(events.at(-1)?.data).toBe("[DONE]")
    expect(stream.translationFailure?.()).toMatchObject({
      errorClass: "translation_pending_overflow",
    })
    expect(stream.push(json(1, JSON_ANSWER))).toEqual([])
    expect(stream.push(end)).toEqual([])
  })
})

test("structuredOutput reads the cached parse, and only a format that constrains the answer", () => {
  const pair = translationPair("openai-chat", "anthropic")
  if (pair === null) throw new Error("missing pair")
  const asked = (response_format?: unknown) => {
    const source = { model: "m", messages: [{ role: "user", content: "hello" }], response_format }
    const request = createTranslatedRequestBody(
      new TextEncoder().encode(JSON.stringify(source)),
      CONTEXT,
    )
    expect(request.structuredOutput()).toBe(false)
    request.bodyFor(pair, "m", "max_tokens")
    return request.structuredOutput()
  }
  expect(asked()).toBe(false)
  expect(asked(null)).toBe(false)
  expect(asked({ type: "text" })).toBe(false)
  expect(asked({ type: "json_object" })).toBe(true)
  expect(
    asked({ type: "json_schema", json_schema: { name: "a", schema: { type: "object" } } }),
  ).toBe(true)
})
