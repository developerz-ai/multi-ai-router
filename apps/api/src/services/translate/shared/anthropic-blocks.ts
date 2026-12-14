import type {
  ParsedAnthropicDocument,
  ParsedAnthropicImageSource,
  ParsedAnthropicRequest,
  ParsedAnthropicToolResult,
} from "./anthropic"
import { BLOCK_JOIN } from "./anthropic-turns"
import type { DropSink } from "./drops"

/**
 * Reading an Anthropic request — the half of the work every `anthropic → *` request translator does
 * identically, whichever OpenAI dialect it is aiming at.
 *
 * Each of the moves here is a *narrowing*: Anthropic states a system prompt as a string or an array
 * of blocks and both OpenAI dialects hold one string; Anthropic states an image as a typed source
 * and OpenAI states a URL; Anthropic states a tool result as blocks with an `is_error` flag and
 * OpenAI states text. Where the narrowing loses content rather than a hint, the loss is either
 * *relocated* (an image inside a tool result) or *reported by name* through the drop sink
 * (`shared/drops.ts`) — never a `400`, and never silent.
 */

/**
 * `is_error` has no OpenAI field in either dialect. Folded into the text, because a failure that
 * reads as a success is worse than a clumsy prefix.
 */
const TOOL_ERROR_PREFIX = "Error: "

/**
 * What a run of `tool_reference` blocks reads as. A tool-search result is often nothing else, and
 * dropped it reached the model as an empty string: it searched, was told nothing, and searched
 * again (prod 2026-12-14). The named tools are already declared — a target with no tool search is
 * sent every deferred tool up front (`shared/tools.ts`) — so their names are the whole answer.
 */
const LOADED_TOOLS_PREFIX = "Loaded tools: "

/**
 * Claude Code opens `system` with a block of its own billing attribution whose `cch=` checksum
 * changes every request. Translated toward an OpenAI dialect it would sit at the very start of
 * `instructions` / the system message and break every prefix-keyed upstream cache. Anthropic
 * itself ignores it for caching; the OpenAI dialects cannot, and it means nothing to them.
 */
export const BILLING_HEADER_PREFIX = "x-anthropic-billing-header:"

/**
 * Multiple system blocks concatenate; the split cannot be reconstructed and is not claimed to be.
 * A block that begins with the billing header is dropped; no other block is touched.
 */
export function systemText(system: ParsedAnthropicRequest["system"]): string {
  if (system === undefined) return ""
  if (typeof system === "string") return system
  return system
    .map((block) => block.text)
    .filter((text) => !text.startsWith(BILLING_HEADER_PREFIX))
    .filter((text) => text.length > 0)
    .join(BLOCK_JOIN)
}

export type RepresentableAnthropicImageSource = Exclude<
  ParsedAnthropicImageSource,
  { readonly type: "file" }
>

/** A Files API id belongs to a provider; cross-dialect translation cannot resolve that state. */
export function readImageSource(
  source: ParsedAnthropicImageSource,
  at: string,
  onDrop: DropSink,
): RepresentableAnthropicImageSource | null {
  if (source.type !== "file") return source
  onDrop({
    field: at,
    reason:
      "is an image with a `file` source, which no OpenAI dialect can carry without provider-side state; dropped",
  })
  return null
}

export function imageUrlFromSource(source: RepresentableAnthropicImageSource): string {
  return source.type === "url" ? source.url : `data:${source.media_type};base64,${source.data}`
}

/** What a `tool_result` becomes on the other side: text for the tool message, images hoisted out. */
export interface ToolResultParts {
  readonly text: string
  /** Images the carrier cannot hold, in order. The caller places them in the turn that follows. */
  readonly images: readonly RepresentableAnthropicImageSource[]
}

/**
 * A `tool_result` block, split into what its target carrier can hold and what it cannot.
 *
 * The Chat tool-result carrier holds text only, and a coding agent's `Read` of a screenshot is
 * exactly a tool result carrying one. Refusing it was a `400` on a turn the agent could not rewrite;
 * dropping it would answer a question about an image the model never saw. So the image is
 * **hoisted**: returned separately, for the caller to place as user content after the entire tool-result
 * run, preserving all call/result adjacency before the additional image turn. `tool_reference` blocks
 * become one line of text naming the tools; any other nested block type is dropped and reported.
 *
 * @param at the block's path in the client's dialect, so a report names a field the caller can find.
 */
export function toolResultParts(
  block: ParsedAnthropicToolResult,
  at: string,
  onDrop: DropSink,
): ToolResultParts {
  const content = block.content
  const texts: string[] = []
  const images: RepresentableAnthropicImageSource[] = []
  const loaded: string[] = []
  if (typeof content === "string") {
    texts.push(content)
  } else if (content !== undefined) {
    for (const [index, nested] of content.entries()) {
      if (nested.type === "text") texts.push(nested.text)
      else if (nested.type === "image") {
        const source = readImageSource(nested.source, `${at}.content[${index}]`, onDrop)
        if (source !== null) images.push(source)
      } else if (nested.type === "tool_reference") loaded.push(nested.tool_name)
      else dropBlock(onDrop, `${at}.content[${index}]`, nested.actual, "a tool result")
    }
  }
  if (loaded.length > 0) texts.push(`${LOADED_TOOLS_PREFIX}${loaded.join(", ")}`)
  const text = texts.join(BLOCK_JOIN)
  return { text: block.is_error === true ? `${TOOL_ERROR_PREFIX}${text}` : text, images }
}

/**
 * A `document` block's text, or null when the target cannot read it.
 *
 * A `text` source *is* text and travels as such. A PDF, a URL, a Files-API id, or nested content has
 * no part every OpenAI-compatible upstream accepts, and is dropped with its media type reported —
 * the caller learns which attachment did not reach the model, instead of a `400` over a turn it
 * could not have rewritten.
 */
export function documentText(
  block: ParsedAnthropicDocument,
  at: string,
  onDrop: DropSink,
): string | null {
  const { source } = block
  if (source.type === "text" && typeof source.data === "string") return source.data
  const media = source.media_type === undefined ? "" : ` (\`${source.media_type}\`)`
  onDrop({
    field: at,
    reason: `is a \`document\` with a \`${source.type}\` source${media}, which no OpenAI dialect can carry; dropped`,
  })
  return null
}

/** One wording for every block type a target cannot represent, so a log line reads the same for all. */
export function dropBlock(onDrop: DropSink, at: string, actual: string, where: string): void {
  onDrop({ field: at, reason: `is a \`${actual}\` block, which ${where} cannot carry; dropped` })
}
