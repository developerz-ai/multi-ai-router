import { startedArguments } from "../shared/anthropic-stream-events"
import { translationPendingLimit } from "../shared/responses-snapshot-recovery"

/**
 * What a chat stream says in `delta.content` when the answer may be the router's structured-output
 * call (`shared/structured-output-anthropic.ts`): the call's JSON and nothing beside it, which is
 * what `response.ts` answers for the same message.
 *
 * Text after the call is dropped. Text before it is the hard half: on a transport that sends the
 * tool under `tool_choice: auto` (`claude-fast/tool-choice.ts`) the model may say a sentence first,
 * and a stream cannot take it back. So when the request asked for structured output, leading text
 * that cannot be the JSON waits: dropped when the call opens, sent when the message ends without
 * one, because an upstream that ignored the tool still has its prose heard.
 *
 * **Nothing else is ever held.** Text opening with `{` is the answer itself (native structured
 * output) and streams as it arrives, and so does all the text of a request that asked for none.
 * Held text past the pending limit is sent: it is prose by then, not a preamble.
 */
export interface StructuredContent {
  /** A text fragment → the content to send now, `""` for none. */
  text(delta: string): string
  /** The structured-output block opened, with whatever `input` its start stated. */
  open(index: number, input: unknown): void
  owns(index: number): boolean
  /** One of its `input_json_delta` fragments → the content to send now. */
  json(index: number, fragment: string): string
  /** Its stop → the whole JSON when no fragment carried it (`startedArguments`). */
  close(index: number): string
  /** The held text, once, for a message that ended with no structured-output call. */
  release(): string
  seen(): boolean
}

export interface StructuredContentOptions {
  /** The request carried a `response_format` that constrains the answer. */
  readonly expected?: boolean | undefined
  readonly maximumPendingBytes?: number | undefined
}

export function createStructuredContent(options: StructuredContentOptions): StructuredContent {
  const limit = translationPendingLimit(options.maximumPendingBytes)
  const blocks = new Set<number>()
  /** The block whose JSON is the answer: the first, for a tool the model is told to call once. */
  let answer: number | undefined
  let stated = ""
  let streamed = false
  /** `undecided` until the text's first visible character says whether it can be the JSON. */
  let mode: "undecided" | "held" | "live" = options.expected === true ? "undecided" : "live"
  let held = ""

  function release(): string {
    const text = held
    held = ""
    mode = "live"
    return text
  }

  return {
    text(delta) {
      if (answer !== undefined) return ""
      if (mode === "live") return delta
      held += delta
      const first = mode === "undecided" ? held.trimStart().at(0) : undefined
      if (first === "{" || held.length > limit) return release()
      if (first !== undefined) mode = "held"
      return ""
    },
    open(index, input) {
      blocks.add(index)
      if (answer !== undefined) return
      answer = index
      stated = startedArguments(input)
      held = ""
    },
    owns: (index) => blocks.has(index),
    json(index, fragment) {
      if (index !== answer) return ""
      streamed ||= fragment.length > 0
      return fragment
    },
    close: (index) => (index === answer && !streamed ? stated : ""),
    release,
    seen: () => answer !== undefined,
  }
}
