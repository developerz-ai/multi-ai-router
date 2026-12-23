import { expect, test } from "bun:test"
import { anthropicToOpenAiChatStream } from "../../../src/services/translate/anthropic-to-openai-chat/stream"
import { anthropicToOpenAiResponsesStream } from "../../../src/services/translate/anthropic-to-openai-responses/stream"
import { openAiChatToAnthropicStream } from "../../../src/services/translate/openai-chat-to-anthropic/stream"
import { openAiChatToOpenAiResponsesStream } from "../../../src/services/translate/openai-chat-to-openai-responses/stream"
import { isTruncationOnly } from "./fixtures"

function frame(body: unknown) {
  return { event: null, data: JSON.stringify(body) }
}
test("indexed late arguments stay attached and tool stop is inferred only at termination", () => {
  const t = openAiChatToAnthropicStream()
  const start = t.push(
    frame({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: '{"x":' } }],
          },
        },
      ],
    }),
  )
  const finish = t.push(frame({ choices: [{ delta: {}, finish_reason: "stop" }] }))
  expect(finish).toEqual([])
  const late = t.push(
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] } }] }),
  )
  const end = t.push({ event: null, data: "[DONE]" })
  const payloads = [...start, ...late, ...end].map((e) => JSON.parse(e.data))
  expect(
    payloads
      .filter((e) => e.delta?.type === "input_json_delta")
      .map((e) => e.delta.partial_json)
      .join(""),
  ).toBe('{"x":1}')
  expect(payloads.find((e) => e.type === "message_delta").delta.stop_reason).toBe("tool_use")
})
test("nonempty Anthropic arguments never gain an empty-object suffix", () => {
  for (const t of [
    anthropicToOpenAiChatStream({ created: 1 }),
    anthropicToOpenAiResponsesStream({ created: 1 }),
  ]) {
    const start = t.push(
      frame({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "a", name: "f" },
      }),
    )
    const delta = t.push(
      frame({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"x":1}' },
      }),
    )
    const stop = t.push(frame({ type: "content_block_stop", index: 0 }))
    t.push(frame({ type: "message_delta", delta: { stop_reason: "tool_use" } }))
    const end = t.push(frame({ type: "message_stop" })).filter((e) => e.data !== "[DONE]")
    const payloads = [...start, ...delta, ...stop, ...end].map((e) => JSON.parse(e.data))
    if (payloads.some((e) => Array.isArray(e.choices))) {
      expect(
        payloads
          .flatMap((e) => e.choices ?? [])
          .flatMap((e) => e.delta?.tool_calls ?? [])
          .map((e) => e.function.arguments ?? "")
          .join(""),
      ).toBe('{"x":1}')
    } else {
      expect(
        payloads
          .filter((e) => e.type === "response.function_call_arguments.done")
          .map((e) => e.arguments),
      ).toEqual(['{"x":1}'])
    }
  }
})
test("a transport-truncated tool stream receives no invented completed arguments", () => {
  for (const t of [
    openAiChatToAnthropicStream(),
    openAiChatToOpenAiResponsesStream({ created: 1 }),
    anthropicToOpenAiChatStream({ created: 1 }),
    anthropicToOpenAiResponsesStream({ created: 1 }),
  ]) {
    t.push(
      frame({
        choices: [
          {
            delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: "{" } }] },
          },
        ],
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "a", name: "f" },
      }),
    )
    expect(isTruncationOnly(t.flush())).toBe(true)
  }
})

// 06.6: `"error": null` is a compatible vendor saying "no error" beside real content.
test("a chunk carrying `error: null` is content, not an upstream failure", () => {
  const chunk = frame({ id: "c", error: null, choices: [{ delta: { content: "hi" } }] })
  for (const translator of [
    openAiChatToAnthropicStream(),
    openAiChatToOpenAiResponsesStream({ created: 1 }),
  ]) {
    const events = translator.push(chunk)
    expect(events.some((event) => event.event === "error")).toBe(false)
    expect(events.map((event) => event.data).join("")).toContain("hi")
  }
})

test("a chunk carrying an `error` object or string still fails the stream", () => {
  for (const error of [{ message: "boom" }, "boom"]) {
    const events = openAiChatToAnthropicStream().push(frame({ error }))
    expect(events.some((event) => event.event === "error")).toBe(true)
  }
})

// OpenRouter states a provider that failed mid-answer on the choice, inside a 200.
test("a chunk whose choice carries the error fails the stream, saying why", () => {
  const failed = frame({
    id: "c",
    choices: [
      {
        index: 0,
        delta: { content: "" },
        finish_reason: "error",
        error: { code: 502, message: "the provider went away" },
      },
    ],
  })
  for (const [translator, terminal] of [
    [openAiChatToAnthropicStream(), "message_stop"],
    [openAiChatToOpenAiResponsesStream({ created: 1 }), "response.completed"],
  ] as const) {
    translator.push(frame({ id: "c", choices: [{ delta: { content: "half an" } }] }))
    const events = [...translator.push(failed), ...translator.flush()]
    expect(events.map((event) => event.data).join("")).toContain("the provider went away")
    expect(events.map((event) => event.event)).not.toContain(terminal)
  }
})
