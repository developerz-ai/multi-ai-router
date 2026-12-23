import type { Dialect } from "@multi-ai-router/core"
import type { Call } from "./wire-answers"

/** What a client of each dialect ends up holding, from a whole body and from a stream. */

export interface Read {
  readonly text: string
  readonly thinking: string
  readonly calls: readonly Call[]
  readonly stop: string
  readonly usage: unknown
}

// Payloads a translator under test emitted: read, not validated.
type Wire = ReturnType<typeof JSON.parse>

/** `""` stays what it is: a call whose arguments a client cannot parse is a defect to see. */
const chatCalls = (calls: Wire): Call[] =>
  (calls ?? []).map((call: Wire) => ({
    id: call.id,
    name: call.function.name,
    args: call.function.arguments,
  }))

export const readBody: Record<Dialect, (body: Wire) => Read> = {
  anthropic: (body) => {
    const joined = (type: string, key: string): string =>
      body.content
        .filter((block: Wire) => block.type === type)
        .map((block: Wire) => block[key])
        .join("")
    return {
      text: joined("text", "text"),
      thinking: joined("thinking", "thinking"),
      calls: body.content
        .filter((block: Wire) => block.type === "tool_use")
        .map(({ id, name, input }: Wire) => ({ id, name, args: JSON.stringify(input) })),
      stop: body.stop_reason,
      usage: body.usage,
    }
  },
  "openai-chat": (body) => ({
    text: body.choices[0].message.content ?? "",
    thinking: body.choices[0].message.reasoning_content ?? "",
    calls: chatCalls(body.choices[0].message.tool_calls),
    stop: body.choices[0].finish_reason,
    usage: body.usage,
  }),
  "openai-responses": (body) => {
    const items = (type: string): Wire[] => body.output.filter((item: Wire) => item.type === type)
    const joined = (list: Wire[]) => list.map((part) => part.text).join("")
    return {
      text: joined(items("message").flatMap((item) => item.content)),
      thinking: joined(items("reasoning").flatMap((item) => item.summary)),
      calls: items("function_call").map((item) => ({
        id: item.call_id,
        name: item.name,
        args: item.arguments,
      })),
      stop: body.incomplete_details?.reason ?? body.status,
      usage: body.usage,
    }
  },
}

/** Folds a client stream into the body its deltas add up to, then reads that. */
export const readStream: Record<Dialect, (stream: string) => Read> = {
  anthropic: (stream) => {
    const body: Wire = { content: [] }
    const args: string[] = []
    for (const event of decode(stream)) {
      if (event.type === "content_block_start") body.content[event.index] = event.content_block
      if (event.type === "message_delta") Object.assign(body, event.delta, { usage: event.usage })
      if (event.type !== "content_block_delta") continue
      const block = body.content[event.index]
      const { text, thinking, partial_json } = event.delta
      if (text !== undefined) block.text += text
      if (thinking !== undefined) block.thinking += thinking
      if (partial_json !== undefined) args[event.index] = (args[event.index] ?? "") + partial_json
    }
    for (const [index, json] of args.entries())
      if (json !== undefined) body.content[index].input = JSON.parse(json)
    return readBody.anthropic(body)
  },
  "openai-chat": (stream) => {
    const message: Wire = { content: "", reasoning_content: "", tool_calls: [] }
    const choice: Wire = { message, finish_reason: null }
    let usage: unknown
    for (const chunk of decode(stream)) {
      usage = chunk.usage ?? usage
      const { delta, finish_reason } = chunk.choices[0] ?? {}
      choice.finish_reason ??= finish_reason
      message.content += delta?.content ?? ""
      message.reasoning_content += delta?.reasoning_content ?? ""
      for (const call of delta?.tool_calls ?? []) {
        const open = message.tool_calls[call.index]
        if (open === undefined) message.tool_calls[call.index] = structuredClone(call)
        else open.function.arguments += call.function.arguments
      }
    }
    return readBody["openai-chat"]({ choices: [choice], usage })
  },
  "openai-responses": (stream) => {
    const live: string[] = []
    let last: Wire
    for (const event of decode(stream)) {
      if (event.type.endsWith(".delta"))
        live[event.output_index] = (live[event.output_index] ?? "") + event.delta
      last = event
    }
    const read = readBody["openai-responses"](last.response)
    // The final object restates the deltas: a client may read either one.
    const restated = last.response.output.map(
      (item: Wire) => item.arguments ?? (item.content ?? item.summary)[0].text,
    )
    if (live.join("\0") !== restated.join("\0")) throw new Error("deltas and final object disagree")
    return read
  },
}

function decode(stream: string): Wire[] {
  return stream
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)))
}
