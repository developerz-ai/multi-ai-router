import { startedArguments } from "../shared/anthropic-stream-events"
import { translationPendingLimit } from "../shared/responses-snapshot-recovery"

/**
 * What a chat stream says in `delta.content` when the answer may be the router's structured-output
 * call (`shared/structured-output-anthropic.ts`): the call's JSON and nothing beside it, which is
 * what `response.ts` answers for the same message.
 *
 * Text after the call is dropped. Text before it is the hard half: on a transport that sends the
 * tool under `tool_choice: auto` (`claude-fast/tool-choice.ts`) the model may say something first,
 * and a stream cannot take it back. So when the answer is due from the tool, leading text waits:
 * dropped when the call opens, sent when the message ends without one, because an upstream that
 * ignored the tool still has its answer heard.
 *
 * **Nothing else is ever held.** An answer Anthropic constrains itself (`output_config.format`)
 * arrives as text, so its caller says no tool call is due and it streams as it arrives. Held text
 * past the pending limit is sent, as an answer that ignored the tool. A call that opens after all
 * cannot be added to it, because the two would parse as neither, so the stream fails there.
 */
export interface StructuredContent {
  /** A text fragment → the content to send now, `""` for none. */
  text(delta: string): string
  /**
   * The structured-output block opened, with whatever `input` its start stated. `false` when the
   * text before it has already been sent: the call's JSON has nowhere to go.
   */
  open(index: number, input: unknown): boolean
  owns(index: number): boolean
  /** One of its `input_json_delta` fragments → the content to send now. */
  json(index: number, fragment: string): string
  /** Its stop → the whole JSON its start stated, when no fragment carried it. */
  close(index: number): string
  /**
   * What is owed when the message ends: the held text if no call came, or the `{}` of a call that
   * stated nothing. A `cut` message is owed no `{}`: the call was never finished.
   */
  end(cut: boolean): string
  seen(): boolean
}

export interface StructuredContentOptions {
  /** The answer is due from the router's tool, so text before its call waits. */
  readonly expected?: boolean | undefined
  readonly maximumPendingBytes?: number | undefined
}

export function createStructuredContent(options: StructuredContentOptions): StructuredContent {
  const limit = translationPendingLimit(options.maximumPendingBytes)
  const blocks = new Set<number>()
  /** The block whose JSON is the answer: the first, for a tool the model is told to call once. */
  let answer: number | undefined
  let stated = ""
  let said = false
  let waiting = options.expected === true
  let sent = false
  let held = ""
  let heldBytes = 0

  function release(): string {
    const text = held
    held = ""
    waiting = false
    sent ||= text.length > 0
    return text
  }

  return {
    text(delta) {
      if (answer !== undefined) return ""
      if (!waiting) return delta
      held += delta
      heldBytes += Buffer.byteLength(delta, "utf8")
      return heldBytes > limit ? release() : ""
    },
    open(index, input) {
      blocks.add(index)
      if (answer === undefined) {
        answer = index
        stated = startedArguments(input)
        held = ""
      }
      return !sent
    },
    owns: (index) => blocks.has(index),
    json(index, fragment) {
      if (index !== answer) return ""
      said ||= fragment.trim().length > 0
      return fragment
    },
    close(index) {
      if (index !== answer || said) return ""
      said = stated.length > 0
      return stated
    },
    end(cut) {
      if (answer === undefined) return release()
      return said || cut ? "" : "{}"
    },
    seen: () => answer !== undefined,
  }
}
