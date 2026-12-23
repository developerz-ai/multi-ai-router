import { startedArguments } from "../shared/anthropic-stream-events"
import type { ToolCallDelta } from "../shared/chat-stream-chunk"

/**
 * A stream's `tool_use` blocks as `delta.tool_calls[]` entries.
 *
 * Keyed by a call ordinal assigned here, because Anthropic's block index counts text blocks too and
 * openai's `index` counts only calls.
 */
export interface ToolBlocks {
  start(
    index: number,
    block: { readonly id?: string | null; readonly name?: string | null; readonly input?: unknown },
  ): ToolCallDelta
  /** An `input_json_delta` fragment, or `null` for a block that is no open call. */
  fragment(index: number, json: string): ToolCallDelta | null
  /** The block's stop: the arguments its start stated when no fragment followed, else `null`. */
  stop(index: number): ToolCallDelta | null
  /** The message's end: `{}` for each call that stated no arguments, unless the answer was `cut`. */
  end(cut: boolean): ToolCallDelta[]
  /** Calls seen so far. */
  count(): number
}

export function createToolBlocks(): ToolBlocks {
  let calls = 0
  /** Open blocks → their call. `stated` is `null` once a fragment carried arguments. */
  const open = new Map<number, { readonly ordinal: number; stated: string | null }>()
  const silent = new Set<number>()
  return {
    start(index, block) {
      const ordinal = calls
      calls += 1
      silent.add(ordinal)
      open.set(index, { ordinal, stated: startedArguments(block.input) })
      return {
        index: ordinal,
        id: block.id ?? "",
        type: "function",
        function: { name: block.name ?? "", arguments: "" },
      }
    },
    fragment(index, json) {
      const call = open.get(index)
      if (call === undefined) return null
      if (json.trim().length > 0) {
        call.stated = null
        silent.delete(call.ordinal)
      }
      return { index: call.ordinal, function: { arguments: json } }
    },
    stop(index) {
      const call = open.get(index)
      open.delete(index)
      if (call === undefined || !call.stated) return null
      silent.delete(call.ordinal)
      return { index: call.ordinal, function: { arguments: call.stated } }
    },
    end: (cut) =>
      cut ? [] : [...silent].map((index) => ({ index, function: { arguments: "{}" } })),
    count: () => calls,
  }
}
