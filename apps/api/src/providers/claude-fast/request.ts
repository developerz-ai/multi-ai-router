import { InvalidRequestError } from "@multi-ai-router/core"
import { z } from "zod"
import type { DropSink } from "../../services/translate/shared/drops"
import { parseExactJson } from "../../services/translate/shared/exact-json"
import {
  type ScrubRuleName,
  scrubSystemPromptWithReport,
  unionScrubRules,
} from "../claude-sdk/scrub"
import { placeCacheBreakpoints } from "./cache"
import type { FastCredential } from "./credential"
import { CLAUDE_FAST_CLI_VERSION, stableUuid, stampIntegrity, versionSuffix } from "./integrity"
import { HUMAN_IDENTITY, SDK_IDENTITY } from "./profile"
import { adaptFastToolChoice } from "./tool-choice"

/**
 * A content block: any object with a string `type`. Checked in place rather than through a
 * `looseObject`, which rebuilds every block of a history that can hold thousands (101 finding
 * 05.6); the blocks this module mutates are copied first, so sharing the parsed ones is safe.
 */
const block = z.custom<{ type: string } & Record<string, unknown>>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === "string",
)
const request = z.looseObject({
  model: z.string().optional(),
  max_tokens: z.number().int().positive(),
  system: z.union([z.string(), z.array(block)]).nullish(),
  messages: z
    .array(
      z.looseObject({
        role: z.enum(["user", "assistant", "system"]),
        content: z.union([z.string(), z.array(block)]),
      }),
    )
    .min(1),
  // Anthropic's toolsets (`computer_toolset_20260801`, `mcp_toolset`) are named by `type` alone.
  tools: z.array(z.looseObject({ name: z.string().optional() })).optional(),
  stream: z.boolean().nullish(),
})
export type FastRequest = z.infer<typeof request>
/**
 * Requests whose raw body never names `cache_control`: `prepareFastRequest` skips the deep walk
 * for an existing breakpoint on these. A side table rather than a field, because every unknown
 * field of the request is copied onto the wire body.
 */
const WITHOUT_CACHE_CONTROL = new WeakSet<FastRequest>()
export function readFastRequest(bytes: Uint8Array | null): FastRequest {
  try {
    const text = new TextDecoder().decode(bytes ?? new Uint8Array())
    const parsed = request.safeParse(JSON.parse(text))
    const result = parsed.data?.messages.some(callsWithLongInteger)
      ? request.safeParse(parseExactJson(text))
      : parsed
    if (result.success) {
      // A key spelled with a `\u` escape still parses as `cache_control`, so any escape keeps the walk.
      if (!text.includes("cache_control") && !text.includes("\\u"))
        WITHOUT_CACHE_CONTROL.add(result.data)
      return result.data
    }
  } catch {
    /* No parser error may retain request content. */
  }
  throw new InvalidRequestError("invalid Claude Messages request for fast mode")
}

/** Checked first because `parseExactJson` costs milliseconds on any history quoting a long number. */
function callsWithLongInteger({ content }: FastRequest["messages"][number]): boolean {
  // Every kind of call carries `input`: `tool_use`, `server_tool_use`, `mcp_tool_use`.
  return typeof content !== "string" && content.some((entry) => holdsLongInteger(entry.input))
}
function holdsLongInteger(value: unknown): boolean {
  if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value)
  return typeof value === "object" && value !== null && Object.values(value).some(holdsLongInteger)
}

/** Native histories/tool names/signatures/cache controls survive; no host context or tools are added. */
export function prepareFastRequest(input: {
  request: FastRequest
  model: string
  identity: FastCredential
  accountId: string
  apiKeyId: string
  sessionKey: string
  /** `false` keeps a structured-output request on the adapted tool (`tool-choice.ts`). */
  nativeStructuredOutput?: boolean
  /** Constraints the native schema reduction restated as text (`tool-choice.ts`). */
  onDrop?: DropSink
}) {
  const { request: original } = input
  const system =
    typeof original.system === "string"
      ? [{ type: "text", text: original.system }]
      : (original.system ?? []).map((entry) => ({ ...entry }))
  const nativeBilling = system.find(
    (entry) =>
      typeof entry.text === "string" && entry.text.startsWith("x-anthropic-billing-header:"),
  )
  const nativeText = typeof nativeBilling?.text === "string" ? nativeBilling.text : null
  // One match for both, so the version checked and the suffix verified are the same field.
  const nativeStamp = nativeText
    ? /\bcc_version=(\d+\.\d+\.\d+)\.(?:([0-9a-f]{3});)?/i.exec(nativeText)
    : null
  const nativeVersion = nativeStamp?.[1]
  const nativeSuffix = nativeStamp?.[2]
  const firstUser = original.messages.find((message) => message.role === "user")
  // An exact client-version gate turned every auto-updated 2.1.345 request into SDK work (#711).
  // Check the client's suffix before recomputing it for the calibrated upstream identity.
  // A suffix match tests the sampled text and hash algorithm, not the rest of the wire profile.
  const reissuedFrom =
    nativeVersion && nativeVersion !== CLAUDE_FAST_CLI_VERSION ? nativeVersion : undefined
  // The text the client sampled: on another build, the one its own stamp verifies. It is not
  // always the turn's first — a session opened by a local command (`/context`) leads with a
  // `<local-command-caveat>` the CLI injected, and the stamp is of the text after it. None
  // verifying is the fallback, as before.
  let firstText: string | undefined
  for (const text of textsOf(firstUser?.content)) {
    if (
      reissuedFrom !== undefined &&
      versionSuffix(text, reissuedFrom) !== nativeSuffix?.toLowerCase()
    )
      continue
    firstText = text
    break
  }
  if (firstText === undefined) return null
  const suffix =
    (reissuedFrom === undefined && nativeSuffix) ||
    versionSuffix(firstText, CLAUDE_FAST_CLI_VERSION)
  // One report per text entry scrubbed; none at all means the scrub never ran (#509).
  const scrubbed: (readonly ScrubRuleName[])[] = []
  const clientSystem = system
    .filter(
      (entry) =>
        entry !== nativeBilling && entry.text !== HUMAN_IDENTITY && entry.text !== SDK_IDENTITY,
    )
    .flatMap((entry) => {
      if (entry.type !== "text" || typeof entry.text !== "string") return [entry]
      // A native request still carries its CLI's own preset, but a harness can append its own
      // `system` blocks: the duplicate `<env>` preamble (and other harness identity lines) is the
      // `claude-sdk:extra-usage-gated` tell on this egress too. Scrub exactly as the SDK path
      // does; `null` drops the whole block rather than sending an empty one.
      const { prompt: text, rules } = scrubSystemPromptWithReport(entry.text)
      scrubbed.push(rules)
      return typeof text === "string" ? [{ ...entry, text }] : []
    })
  const namespace = `${input.accountId}\0${input.apiKeyId}\0${input.sessionKey}`
  const sessionId = stableUuid(namespace)
  // The human prompts so far, in order: a generic client's prompt id is stable across the tool
  // turns that answer one prompt and changes with the next. Only the human messages are hashed —
  // tool results and assistant turns, the bulk of a long history, cannot change which prompt this
  // is (101 finding 05.6: the whole-history `JSON.stringify` cost 1–3 ms per request).
  const humans: FastRequest["messages"] = []
  for (const message of original.messages)
    if (
      message.role === "user" &&
      (typeof message.content === "string" ||
        !message.content.some((entry) => entry.type === "tool_result"))
    )
      humans.push(message)
  const prompts = humans.length
  const promptId =
    (nativeText && /\bcc_prompt_id=([0-9a-f-]{36});/i.exec(nativeText)?.[1]) ||
    stableUuid(`${namespace}\0${JSON.stringify(humans)}`)
  const incomingOrigin = nativeText && /\bcc_turn_origin=([a-z_]{1,32});/.exec(nativeText)?.[1]
  const subagent = nativeText?.includes("cc_is_subagent=true;") === true
  // Native helpers deliberately omit origin; generic calls have no private CLI attribution to retain.
  const origin = incomingOrigin
    ? incomingOrigin === "sdk"
      ? "human"
      : incomingOrigin
    : nativeText?.includes("cch=") || subagent
      ? null
      : "human"
  const promptIndex =
    (nativeText && /\bcc_prompt_index=(\d+);/.exec(nativeText)?.[1]) || String(prompts)
  const turnIndex =
    (nativeText && /\bcc_turn_index=(\d+);/.exec(nativeText)?.[1]) ||
    String(original.messages.filter((message) => message.role === "assistant").length + 1)
  const previous = nativeText && /\bcc_prev_req=(req_[A-Za-z0-9_-]{1,36});/.exec(nativeText)?.[1]
  const billing =
    `x-anthropic-billing-header: cc_version=${CLAUDE_FAST_CLI_VERSION}.${suffix}; cc_entrypoint=cli; cch=00000;` +
    (subagent ? " cc_is_subagent=true;" : "") +
    (previous ? ` cc_prev_req=${previous};` : "") +
    (origin || subagent ? ` cc_prompt_id=${promptId};` : "") +
    (origin
      ? ` cc_turn_origin=${origin}; cc_prompt_index=${promptIndex}; cc_turn_index=${turnIndex};`
      : "")
  // Only the last message is mutated below (its tail takes a cache breakpoint), so only it is
  // copied; earlier messages are shared with the parsed request, which a native-schema retry
  // prepares again from and so must stay unmutated.
  const tail = original.messages.at(-1)
  const messages = [
    ...original.messages.slice(0, -1),
    ...(tail === undefined
      ? []
      : [
          {
            ...tail,
            content:
              typeof tail.content === "string"
                ? tail.content
                : tail.content.map((entry) => ({ ...entry })),
          },
        ]),
  ]
  // The native tool-provenance header lists tools already used, not the available schema.
  const toolNames = original.messages.flatMap((message) =>
    message.role === "assistant" && Array.isArray(message.content)
      ? message.content.flatMap((entry) =>
          entry.type === "tool_use" && typeof entry.name === "string" ? [entry.name] : [],
        )
      : [],
  )
  const tools = original.tools?.map((tool) => ({ ...tool })) ?? []
  const identityBlock = system.find(
    (entry) => entry.text === HUMAN_IDENTITY || entry.text === SDK_IDENTITY,
  )
  const outputSystem: Record<string, unknown>[] = [
    { type: "text", text: billing },
    { ...(identityBlock ?? { type: "text" }), text: subagent ? SDK_IDENTITY : HUMAN_IDENTITY },
    ...clientSystem,
  ]
  const copied: Record<string, unknown> = {
    model: input.model,
    messages,
    system: outputSystem,
    tools,
    metadata: {
      user_id: JSON.stringify({
        device_id: input.identity.deviceId,
        account_uuid: input.identity.accountUuid,
        session_id: sessionId,
      }),
    },
    max_tokens: original.max_tokens,
  }
  // Keep new protocol fields and per-turn instructions instead of flattening them into prose.
  for (const [key, value] of Object.entries(original))
    if (!Object.hasOwn(copied, key) && key !== "stream") copied[key] = value
  // After the copy, where `tool_choice`, `thinking` and `output_config` arrive (`tool-choice.ts`).
  const adaptation = adaptFastToolChoice(copied, {
    native: input.nativeStructuredOutput !== false,
    ...(input.onDrop === undefined ? {} : { onDrop: input.onDrop }),
  })
  const body: Record<string, unknown> = { ...adaptation.body }
  if (body.cache_control === undefined)
    placeCacheBreakpoints({
      system: outputSystem,
      messages,
      tools: body.tools,
      unmarked: WITHOUT_CACHE_CONTROL.has(original),
      native: nativeText !== null,
    })
  body.stream = true
  return {
    text: stampIntegrity(body, CLAUDE_FAST_CLI_VERSION),
    streaming: original.stream === true,
    sessionId,
    promptId: origin || subagent ? promptId : undefined,
    subagent,
    toolNames,
    /** What the invoker must check on a non-streaming answer; `null` when nothing was adapted. */
    forcedTool: adaptation.adapted,
    /** Set when the schema travels natively: the invoker's key for remembering a refusal. */
    nativeSchema: adaptation.nativeSchema,
    /** The scrub rules that changed the system text sent; absent when no text was scrubbed. */
    scrubRules: scrubbed.length === 0 ? undefined : unionScrubRules(scrubbed),
    /** The native CLI build re-issued under the pin; absent for the pinned build and generic requests. */
    reissuedFrom,
  }
}

/**
 * A turn's own texts in order, CLI-injected `<system-reminder>` entries left out; one empty text for
 * none. Lazy: the caller nearly always stops at the first of what may be thousands of entries.
 */
function* textsOf(
  value: FastRequest["messages"][number]["content"] | undefined,
): Generator<string> {
  if (typeof value === "string") {
    yield value
    return
  }
  let none = true
  for (const entry of value ?? []) {
    if (
      entry.type !== "text" ||
      typeof entry.text !== "string" ||
      entry.text.startsWith("<system-reminder>")
    )
      continue
    none = false
    yield entry.text
  }
  if (none) yield ""
}
