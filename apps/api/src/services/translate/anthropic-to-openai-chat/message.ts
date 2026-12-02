import type { ParsedAnthropicBlock, ParsedAnthropicMessage } from "../shared/anthropic"
import {
  documentText,
  dropBlock,
  imageUrlFromSource,
  readImageSource,
  toolResultParts,
} from "../shared/anthropic-blocks"
import { type CacheMark, toolResultCacheControl } from "../shared/cache-control"
import type { DropSink } from "../shared/drops"
import type { OpenAiChatPart, OpenAiChatRole, OpenAiChatToolCall } from "../shared/openai-chat"
import { rejectField } from "../shared/reject"
import { geminiExtraContent } from "../shared/thought-signature"
import { argumentsFromInput } from "../shared/tools"

const TARGET = "an openai-chat message"

export interface Draft {
  readonly role: OpenAiChatRole
  readonly parts: OpenAiChatPart[]
  readonly toolCalls: OpenAiChatToolCall[]
  readonly toolCallId?: string
}

export function appendMessage(
  drafts: Draft[],
  message: ParsedAnthropicMessage,
  at: string,
  onDrop: DropSink,
  mark: CacheMark,
): void {
  const blocks: readonly ParsedAnthropicBlock[] =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content

  const parts: OpenAiChatPart[] = []
  const toolCalls: OpenAiChatToolCall[] = []

  for (const [index, block] of blocks.entries()) {
    const field = `${at}.content[${index}]`
    switch (block.type) {
      case "text":
        if (block.text.length > 0)
          parts.push({ type: "text", text: block.text, ...mark(block.cache_control) })
        break
      case "image": {
        const source = readImageSource(block.source, field, onDrop)
        if (source !== null)
          parts.push({
            type: "image_url",
            image_url: { url: imageUrlFromSource(source) },
            ...mark(block.cache_control),
          })
        break
      }
      case "tool_use":
        toolCalls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: argumentsFromInput(block.input) },
          // A Gemini-issued `thought_signature` survives the openai-chat intermediate
          // representation so it reaches a Gemini target; anything else is `undefined` and stays
          // absent on the wire.
          extra_content: geminiExtraContent(block.thought_signature, block.extra_content),
        })
        break
      case "tool_result": {
        const result = toolResultParts(block, field, onDrop)
        drafts.push({
          role: "tool",
          toolCallId: block.tool_use_id,
          parts: [{ type: "text", text: result.text, ...mark(toolResultCacheControl(block)) }],
          toolCalls: [],
        })
        parts.push(
          ...result.images.map((source) => ({
            type: "image_url" as const,
            image_url: { url: imageUrlFromSource(source) },
          })),
        )
        break
      }
      case "document": {
        const text = documentText(block, field, onDrop)
        if (text !== null && text.length > 0)
          parts.push({ type: "text", text, ...mark(block.cache_control) })
        break
      }
      case "thinking":
      case "redacted_thinking":
        // Documented drop. Re-sending a reasoning block as plain text would put the model's own
        // scratchpad into the transcript as if a participant had said it.
        break
      case "tool_addition":
      case "tool_removal":
        // Only meaningful inside a `system` turn (`anthropic-system-turns.ts`).
        dropBlock(onDrop, field, block.type, TARGET)
        break
      default:
        // `server_tool_use`, `web_search_tool_result`, and whatever Anthropic ships next: the
        // provider's own artifacts, whose visible outcome is already in the text blocks beside them.
        dropBlock(onDrop, field, block.actual, TARGET)
    }
  }

  if (message.role === "user" && toolCalls.length > 0) {
    rejectField(
      `${at}.content`,
      "carries a `tool_use` block on a user turn, which openai-chat cannot express",
    )
  }
  if (parts.length === 0 && toolCalls.length === 0) return
  drafts.push({ role: message.role, parts, toolCalls })
}
