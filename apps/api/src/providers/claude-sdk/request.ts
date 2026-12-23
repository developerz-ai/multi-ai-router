import { InvalidRequestError } from "@multi-ai-router/core"
import { z } from "zod"
import {
  anthropicToolChoiceSchema,
  type ParsedAnthropicToolChoice,
} from "../../services/translate/shared/anthropic"
import { parseExactJson } from "../../services/translate/shared/exact-json"
import { type Reasoning, readReasoning } from "./reasoning"
import { type DeclaredTool, readToolList } from "./tools"

/**
 * The Anthropic Messages request, read **once**, as the four things a `query()` launch needs from it.
 *
 * This is the labeled exception to "never parse a passthrough body" (CLAUDE.md non-negotiable 8):
 * the SDK is handed a prompt and a set of options, not bytes, so there is nothing to forward and the
 * body has to be decoded. What the exception buys is bounded by decoding it **once** — the prompt,
 * the tool registration, the system prompt, and the response shape all come out of this single pass
 * rather than out of four (`session/conversation.ts` and `tools/register.ts` each document the same
 * rule from their own side).
 *
 * Read loosely on purpose, for the reason `conversation.ts` states: `services/translate` owns the
 * fidelity contract and already refused anything it cannot represent by the time a body reaches
 * here. Re-imposing it would put the same refusal in two layers with the wrong one winning, and a
 * content block this build has never seen must still reach the model as *something* rather than
 * fail a turn (`prompt.ts` decides what).
 *
 * Invalid Messages envelopes are rejected before acquiring a subprocess slot. Unknown content
 * block types remain available to the prompt renderer's supported fallback.
 */

/** A content block as the client sent it. `type` is the only field this layer branches on. */
const blockSchema = z.looseObject({ type: z.string() })

/**
 * `system` is a real mid-conversation role (Anthropic SDK 0.131 `MessageParam.role`): per-turn
 * instructions, and — beta — `tool_addition` / `tool_removal` blocks. Clients such as Oh My Pi send
 * one after a tool result. Refusing it failed the whole turn on a subscription Account while the
 * same body succeeded on an API-key one.
 */
const messageSchema = z.looseObject({
  role: z.enum(["user", "assistant", "system"]),
  content: z.union([z.string(), z.array(blockSchema)]),
  /** `system` only. Unknown values are the default, `"never"`: shown rather than silently hidden. */
  clear_at: z.unknown().optional(),
})

const systemSchema = z.union([z.string(), z.array(z.looseObject({ type: z.string() }))])

const requestSchema = z.looseObject({
  messages: z.array(messageSchema).min(1),
  system: systemSchema.nullish(),
  tools: z.unknown().optional(),
  stream: z.boolean().nullish(),
  // Unknown on purpose, like `tools` above: the shape decision is `readToolChoice`'s alone, so a
  // `tool_choice` this build does not recognize costs the *field* — never, via a failed object
  // parse, the whole request (messages, system, and tools with it).
  tool_choice: z.unknown().optional(),
  // Unknown for the same reason: `reasoning.ts` decides, and a value it cannot carry costs the
  // option, never the turn.
  thinking: z.unknown().optional(),
  output_config: z.unknown().optional(),
  // The pre-GA spelling of `output_config.format`. Read only to refuse it (`rejectStructuredOutput`).
  output_format: z.unknown().optional(),
})

export type SdkRequestRole = "user" | "assistant" | "system"

export interface SdkRequestMessage {
  readonly role: SdkRequestRole
  /** Verbatim: a string body stays a string, blocks stay blocks. `prompt.ts` renders them. */
  readonly content: string | readonly Readonly<Record<string, unknown>>[]
  /**
   * A `system` message with `clear_at: "next_user_message"` that a later user message has already
   * followed. The API keeps it in the array but no longer shows it to the model, so the prompt
   * skips it — while its position still counts for lineage, because the client resends it.
   */
  readonly cleared?: boolean
}

export interface SdkRequest {
  readonly messages: readonly SdkRequestMessage[]
  /**
   * The client's own system prompt, flattened to the SDK's `string | string[]` shape.
   *
   * Null when the client sent none, which is *not* the same as an empty one: omitting the option
   * leaves the SDK with no system prompt at all, and that is what a client sending none asked for.
   * The Claude Code preset is deliberately never substituted here — it is a per-Account setting, not
   * a default (docs/idea/11-anthropic-agent-sdk.md §8).
   */
  readonly system: string | readonly string[] | null
  /** The client's toolkit, for `createPassthrough`. Empty means a plain chat turn (§7). */
  readonly tools: readonly DeclaredTool[]
  /** Whether the client asked for SSE. Decides the response shape, never how the SDK is read. */
  readonly stream: boolean
  /**
   * The client's `tool_choice`, or null for a client that sent none — or sent one this build cannot
   * recognize, which is the same thing here — and absence is `"auto"` in every way that matters
   * (the SDK has no forcing knob of its own; `auto` and absence both mean "register everything, let
   * the model choose"). `"none"`, `"any"`, and `"tool"` each change what `createPassthrough`
   * registers and, for a non-streaming turn, whether the invoker refuses a turn that never produced
   * the forced call (`tools/register.ts`, docs/idea/11-anthropic-agent-sdk.md §7 item 9). The one
   * unrecognized shape that is *not* null is the near miss — a recognized `type` whose payload the
   * schema refuses — which `readToolChoice` throws on rather than degrade.
   */
  readonly toolChoice: ParsedAnthropicToolChoice | null
  /** The client's `thinking`, as the SDK option. Null when absent or unusable: the SDK default. */
  readonly thinking: Reasoning["thinking"]
  /** The client's `output_config.effort`. Null when absent or unusable: the SDK default. */
  readonly effort: Reasoning["effort"]
  /** What `reasoning.ts` dropped rather than refuse. Reported, never a `400`. */
  readonly ignored: Reasoning["ignored"]
}

export function readSdkRequest(body: Uint8Array | null): SdkRequest {
  if (body === null || body.length === 0)
    throw new InvalidRequestError("the Claude SDK request body must contain a Messages request")

  let parsed: unknown
  try {
    parsed = parseExactJson(new TextDecoder().decode(body))
  } catch {
    throw new InvalidRequestError("the Claude SDK request body must be valid JSON")
  }

  const result = requestSchema.safeParse(parsed)
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".") || "body"
    throw new InvalidRequestError(
      `the Claude SDK request has invalid ${field}; messages must be a non-empty array with user, assistant, or system content`,
    )
  }
  rejectServerTools(result.data.tools)
  rejectStructuredOutput(result.data.output_config, result.data.output_format)

  return {
    messages: readMessages(result.data.messages),
    system: readSystem(result.data.system),
    tools: readToolList(result.data.tools),
    stream: result.data.stream === true,
    toolChoice: readToolChoice(result.data.tool_choice),
    ...readReasoning(result.data.thinking, result.data.output_config),
  }
}

/**
 * Anthropic *server tools* — any declared tool whose `type` is neither absent nor `"custom"`: web
 * search, the advisor, web fetch, computer use — run on Anthropic's side of the API, which this
 * transport cannot reach: it registers client tools only, and the SDK's own built-ins stay outside
 * the allowlist (CLAUDE.md non-negotiable 2). Fast mode and API-key accounts relay them natively
 * (Claude Code sends `web_search_20250305` whenever WebSearch is on), so the refusal is retryable,
 * exactly as `STRUCTURED_OUTPUT_UNCARRIED` is: its tail is the phrase `failure-rules-request.ts`
 * classifies as `claude-sdk:server-tool-unsupported`. Through 2.83.1 it was a plain
 * `InvalidRequestError`, a `400` with no failover. Thrown before a slot is taken. Only the index is
 * echoed: the `type` is client-supplied bytes of unbounded shape.
 */
export const SERVER_TOOLS_UNCARRIED =
  "server tools (web search, the advisor and other non-client tools) cannot be carried by the Claude Agent SDK transport"

function rejectServerTools(value: unknown): void {
  if (!Array.isArray(value)) return
  for (const [index, tool] of value.entries()) {
    if (typeof tool !== "object" || tool === null) continue
    const type: unknown = Reflect.get(tool, "type")
    if (type !== undefined && type !== "custom")
      throw new Error(`tools[${index}].type: ${SERVER_TOOLS_UNCARRIED}`)
  }
}

/**
 * Thrown, never degraded, when the client constrained the answer's shape: the Agent SDK has no
 * carrier for `output_config.format` (or its older top-level spelling `output_format`), so launching
 * anyway answered a `generateObject` caller free prose as a `200` (developerz.ai plan 101 slice 09,
 * R1). The SDK's own `outputFormat` is a CLI-executed end-turn tool, which the allowlist forbids
 * (`allowlist.ts`). Fast mode and API-key accounts carry the field natively, so the refusal is
 * retryable: its tail is the phrase `failure-rules-request.ts` classifies as
 * `claude-sdk:structured-output-unsupported`. Thrown before a slot is taken. Null is absence.
 */
export const STRUCTURED_OUTPUT_UNCARRIED =
  "structured output (output_config.format) cannot be carried by the Claude Agent SDK transport"

function rejectStructuredOutput(outputConfig: unknown, outputFormat: unknown): void {
  const format =
    typeof outputConfig === "object" && outputConfig !== null
      ? Reflect.get(outputConfig, "format")
      : undefined
  if (
    (format === undefined || format === null) &&
    (outputFormat === undefined || outputFormat === null)
  )
    return
  throw new Error(`the request's ${STRUCTURED_OUTPUT_UNCARRIED}`)
}

/** The variants `anthropicToolChoiceSchema` discriminates on — the near-miss test's vocabulary. */
const KNOWN_TOOL_CHOICE_TYPES: ReadonlySet<string> = new Set(["auto", "any", "none", "tool"])

/**
 * The client's `tool_choice`, read as loosely as the rest of the body: a shape this build has
 * never seen — a foreign variant, or an explicit `null`, which is a common wire spelling of "no
 * preference" — is the *field's* absence, never the request's. The same rule `readToolList` applies
 * to `tools`, for the reason the module header gives: a choice shape this build has never seen must
 * still run as an `"auto"`-shaped turn rather than fail the whole conversation.
 *
 * The near miss is the one exception. A `type` this vocabulary recognizes carrying a payload the
 * schema refuses — `{"type":"tool"}` without its `name`, a `name` that is not a string — is a
 * client that *tried* to force a call and got the shape wrong, and Anthropic's own API answers it
 * `400`. Degrading that to `"auto"` would be the silent downgrade this issue exists to kill in its
 * most invisible form: nothing visibly changes, the turn just runs optional. So it throws the same
 * client-`400` family `tools/register.ts` already throws (`errors.ts`
 * `claude-sdk:tool-choice-unsatisfiable`).
 */
function readToolChoice(value: unknown): ParsedAnthropicToolChoice | null {
  const result = anthropicToolChoiceSchema.safeParse(value)
  if (result.success) return result.data

  const type = recognizedToolChoiceType(value)
  if (type === null) return null

  // The sentence's tail is load-bearing: `errors.ts` matches it to classify this refusal as
  // `invalid-request` (a client `400`), never as an account failure. The type literal is echoed
  // rather than the payload — it is one of four known words, and a failed payload is
  // client-supplied bytes of unbounded shape.
  throw new Error(
    `tool_choice's type "${type}" is recognized but its payload is one this router cannot read`,
  )
}

/**
 * The failed parse's `type`, when it is a variant this vocabulary knows — the one signal that
 * separates a misspelt known shape (a near miss) from a shape this build never knew (foreign).
 */
function recognizedToolChoiceType(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null
  const type: unknown = Reflect.get(value, "type")
  return typeof type === "string" && KNOWN_TOOL_CHOICE_TYPES.has(type) ? type : null
}

function readMessages(messages: readonly z.infer<typeof messageSchema>[]): SdkRequestMessage[] {
  const lastUser = messages.findLastIndex((message) => message.role === "user")
  return messages.map((message, index) => {
    const read: SdkRequestMessage = { role: message.role, content: message.content }
    const cleared =
      message.role === "system" && message.clear_at === "next_user_message" && index < lastUser
    return cleared ? { ...read, cleared } : read
  })
}

/**
 * Anthropic's `system` is a string or a list of text blocks; the SDK takes a string or a list of
 * strings. A non-text block in that list has no target, so it is dropped rather than rendered —
 * the alternative is inventing system-prompt text the client never wrote.
 */
function readSystem(system: z.infer<typeof systemSchema> | null | undefined): SdkRequest["system"] {
  if (system === null || system === undefined) return null
  if (typeof system === "string") return system.length === 0 ? null : system

  const parts: string[] = []
  for (const block of system) {
    const text: unknown = block.text
    if (block.type === "text" && typeof text === "string" && text.length > 0) parts.push(text)
  }
  return parts.length === 0 ? null : parts
}
