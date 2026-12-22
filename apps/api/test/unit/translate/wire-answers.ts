import type { Dialect } from "@multi-ai-router/core"

/**
 * One answer, written the way each upstream dialect writes it, whole and streamed.
 * `client-answers.ts` reads it back as each client does; `answer-parity.test.ts` crosses the two.
 */

export interface Call {
  readonly id: string
  readonly name: string
  /** The argument text as the model wrote it; `""` for a call that took none. */
  readonly args: string
}

export interface Answer {
  readonly thinking?: string
  readonly text?: string
  readonly calls?: readonly Call[]
  readonly stop: "end" | "tool" | "length"
}

type Json = Record<string, unknown>
// Payloads this file built itself: read, not validated.
type Wire = ReturnType<typeof JSON.parse>

export const DIALECTS = ["anthropic", "openai-chat", "openai-responses"] as const

const ANTHROPIC_STOP = { end: "end_turn", tool: "tool_use", length: "max_tokens" }
const CHAT_STOP = { end: "stop", tool: "tool_calls", length: "length" }

const CHAT_USAGE = { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 }
const RESPONSES_USAGE = { input_tokens: 9, output_tokens: 7, total_tokens: 16 }

/** Two fragments, cut inside the value, so a client that keeps only one of them is caught. */
const halves = (value: string): string[] => {
  const middle = Math.ceil(value.length / 2)
  return [value.slice(0, middle), value.slice(middle)].filter((part) => part.length > 0)
}

const chatCall = (call: Call, index: number, args: string) => ({
  index,
  id: call.id,
  type: "function",
  function: { name: call.name, arguments: args },
})

function responsesItems(answer: Answer): Json[] {
  const { thinking, text, calls = [] } = answer
  return [
    ...(thinking === undefined
      ? []
      : [{ id: "rs", type: "reasoning", summary: [{ type: "summary_text", text: thinking }] }]),
    ...(text === undefined
      ? []
      : [{ id: "ms", type: "message", content: [{ type: "output_text", text }] }]),
    ...calls.map((call) => ({
      id: `fc_${call.id}`,
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: call.args,
    })),
  ]
}

export const writeBody: Record<Dialect, (answer: Answer) => Json> = {
  anthropic: ({ thinking, text, calls = [], stop }) => ({
    id: "up",
    model: "u",
    content: [
      ...(thinking === undefined ? [] : [{ type: "thinking", thinking, signature: "s" }]),
      ...(text === undefined ? [] : [{ type: "text", text }]),
      ...calls.map(({ id, name, args }) => ({
        type: "tool_use",
        id,
        name,
        input: JSON.parse(args || "{}"),
      })),
    ],
    stop_reason: ANTHROPIC_STOP[stop],
    usage: { input_tokens: 9, output_tokens: 7 },
  }),
  "openai-chat": ({ thinking, text, calls = [], stop }) => ({
    id: "up",
    model: "u",
    choices: [
      {
        index: 0,
        message: {
          content: text ?? null,
          ...(thinking === undefined ? {} : { reasoning_content: thinking }),
          ...(calls.length === 0
            ? {}
            : { tool_calls: calls.map((call, index) => chatCall(call, index, call.args)) }),
        },
        finish_reason: CHAT_STOP[stop],
      },
    ],
    usage: CHAT_USAGE,
  }),
  "openai-responses": (answer) => ({
    id: "up",
    model: "u",
    status: answer.stop === "length" ? "incomplete" : "completed",
    incomplete_details: answer.stop === "length" ? { reason: "max_output_tokens" } : null,
    output: responsesItems(answer),
    usage: RESPONSES_USAGE,
  }),
}

/** The stream's payloads; {@link writeStream} frames them. */
const payloads: Record<Dialect, (answer: Answer) => Json[]> = {
  anthropic: ({ thinking, text, calls = [], stop }) => {
    const blocks = [
      ...(thinking === undefined
        ? []
        : [{ start: { type: "thinking" }, key: "thinking", value: thinking }]),
      ...(text === undefined ? [] : [{ start: { type: "text" }, key: "text", value: text }]),
      ...calls.map(({ id, name, args }) => ({
        start: { type: "tool_use", id, name, input: {} },
        key: "partial_json",
        value: args,
      })),
    ]
    const kind = {
      thinking: "thinking_delta",
      text: "text_delta",
      partial_json: "input_json_delta",
    }
    return [
      { type: "message_start", message: { id: "up", model: "u", usage: { input_tokens: 9 } } },
      ...blocks.flatMap(({ start, key, value }, index) => [
        { type: "content_block_start", index, content_block: start },
        ...halves(value).map((part) => ({
          type: "content_block_delta",
          index,
          delta: { type: kind[key as keyof typeof kind], [key]: part },
        })),
        { type: "content_block_stop", index },
      ]),
      {
        type: "message_delta",
        delta: { stop_reason: ANTHROPIC_STOP[stop] },
        usage: { output_tokens: 7 },
      },
      { type: "message_stop" },
    ]
  },
  "openai-chat": ({ thinking = "", text = "", calls = [], stop }) => {
    const chunk = (delta: Json, finish_reason: string | null = null) => ({
      id: "up",
      model: "u",
      choices: [{ index: 0, delta, finish_reason }],
    })
    return [
      ...halves(thinking).map((part) => chunk({ reasoning_content: part })),
      ...halves(text).map((part) => chunk({ content: part })),
      ...calls.flatMap((call, index) => [
        chunk({ tool_calls: [chatCall(call, index, "")] }),
        ...halves(call.args).map((part) =>
          chunk({ tool_calls: [{ index, function: { arguments: part } }] }),
        ),
      ]),
      chunk({}, CHAT_STOP[stop]),
      { id: "up", model: "u", choices: [], usage: CHAT_USAGE },
    ]
  },
  "openai-responses": (answer) => {
    const delta = {
      reasoning: "response.reasoning_summary_text.delta",
      message: "response.output_text.delta",
      function_call: "response.function_call_arguments.delta",
    }
    const empty = {
      reasoning: { summary: [] },
      message: { content: [] },
      function_call: { arguments: "" },
    }
    return [
      { type: "response.created", response: { id: "up", model: "u" } },
      ...responsesItems(answer).flatMap((item, output_index) => {
        const { type, id, arguments: args, content, summary } = item as Wire
        const kind = type as keyof typeof delta
        const value: string = args ?? (content ?? summary)[0].text
        return [
          {
            type: "response.output_item.added",
            output_index,
            item: { ...item, ...empty[kind] },
          },
          ...halves(value).map((part) => ({
            type: delta[kind],
            item_id: id,
            output_index,
            ...(kind === "message" ? { content_index: 0 } : {}),
            delta: part,
          })),
          { type: "response.output_item.done", output_index, item },
        ]
      }),
      {
        type: answer.stop === "length" ? "response.incomplete" : "response.completed",
        response: writeBody["openai-responses"](answer),
      },
    ]
  },
}

export function writeStream(dialect: Dialect, answer: Answer, newline = "\n"): string {
  const frames = payloads[dialect](answer).map((payload) => {
    const event = dialect === "openai-chat" ? "" : `event: ${payload.type}${newline}`
    return `${event}data: ${JSON.stringify(payload)}${newline}${newline}`
  })
  if (dialect === "openai-chat") frames.push(`data: [DONE]${newline}${newline}`)
  return frames.join("")
}
