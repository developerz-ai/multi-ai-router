import type { Dialect } from "@multi-ai-router/core"
import {
  type FailureClassification,
  readErrorFacts,
  type UpstreamFailureKind,
} from "../../providers"
import { openAiChatFailure } from "../translate/shared/response-error"
import { protocolFailure, readResponseTerminal } from "../usage/response-terminal"
import { responseObject } from "../usage/response-usage"
import type { SuccessPeekInput } from "./success-wall"

/** What the success peek reads off one frame: a wall, a preamble to read past, or neither. */

/** Opens a response and carries no output: read past, so the event after it can still decide. */
const PREAMBLE: Readonly<Record<Dialect, readonly string[]>> = {
  anthropic: ["message_start", "ping"],
  "openai-chat": [],
  // Codex states `response.metadata` (and its vendor-prefixed spelling) between the preamble and the
  // first output or the in-stream wall (prod 2026-11-24: 26 overloads committed on it).
  "openai-responses": [
    "response.created",
    "response.in_progress",
    "response.metadata",
    "codex.response.metadata",
  ],
}

/**
 * The status a wall answers with. A clock fixes `429`, a human `402`; an exhausted upstream with no
 * finer word is capacity, `503`. Total over the vocabulary, so a new kind is decided here.
 */
export const WALL_STATUS: Readonly<Record<UpstreamFailureKind, number>> = {
  "rate-limited": 429,
  "credits-exhausted": 402,
  auth: 401,
  "invalid-request": 400,
  "model-unsupported": 404,
  "server-error": 503,
  overloaded: 503,
  "stale-session": 503,
  "busy-session": 503,
  "subprocess-crash": 503,
  unknown: 502,
}

/**
 * The driver's own reading of a success payload first (MiniMax's `base_resp`, Codex's stream
 * codes), then the dialect's explicit error shape, worded into a kind by the driver's rules. An
 * explicit error no rule names is still an error: a retryable `server-error`.
 */
export function classifyPayload(
  input: Pick<SuccessPeekInput, "dialect" | "driver">,
  headers: Headers,
  payload: unknown,
  event: string | undefined,
): FailureClassification | null {
  const own = input.driver.responseObservation?.inspectPayload?.(payload, event) ?? null
  if (own !== null) return own
  const terminal = readResponseTerminal(input.dialect, payload, event)
  return terminal.failure === null ? null : classifyStatedError(input, headers, payload)
}

/**
 * An error a `2xx` states in a frame, by the driver's own rules. The peek reads it here before the
 * answer is committed and the relay after (`chain-relay.ts`), so one frame means one thing on either
 * side of the first keepalive.
 */
export function classifyStatedError(
  input: Pick<SuccessPeekInput, "dialect" | "driver">,
  headers: Headers,
  payload: unknown,
): FailureClassification {
  const body = errorBody(input.dialect, payload)
  const worded = input.driver.classifyFailure({ status: 200, headers, body })
  if (worded !== null) return worded
  const { message } = readErrorFacts(body)
  return { ...protocolFailure(UNNAMED_ERROR), ...(message === undefined ? {} : { message }) }
}

/** An explicit error no driver rule names. */
export const UNNAMED_ERROR = "protocol:explicit-error"

/** The error a payload states, at the top, where the rules and a client's SDK look: OpenRouter states one on the choice. */
export function errorBody(dialect: Dialect, payload: unknown): unknown {
  if (dialect !== "openai-chat") return payload
  return openAiChatFailure(responseObject(payload) ?? {}) ?? payload
}

/** The declared media type, lowercased, without its parameters. */
export function mediaType(headers: Headers): string | undefined {
  return headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
}

/**
 * A `2xx` that declares itself an HTML page — a gateway's error page, a captive proxy, a maintenance
 * banner — answered no model request in any dialect, so it is a wall before a byte is read: relayed,
 * the client got a page under a `200` and the row read `success` (slice 17 stream sweep). Keyed on
 * the declared type alone, never on a missing one: a real event stream has come with no
 * `content-type` at all (prod 2026-10-04). The page itself is never relayed.
 */
export const NON_MODEL_PAGE = {
  classification: protocolFailure("protocol:non-model-body"),
  status: WALL_STATUS["server-error"],
  bodyText: JSON.stringify({
    error: {
      type: "api_error",
      message: "upstream answered 200 with an HTML page, not a model response",
    },
  }),
} as const

export function isPreamble(dialect: Dialect, payload: unknown, event: string | undefined): boolean {
  const type =
    typeof payload === "object" && payload !== null && "type" in payload
      ? (payload as { readonly type: unknown }).type
      : event
  return typeof type === "string" && isPreambleName(dialect, type)
}

/** A frame named as one that opens a response and carries no output (`PREAMBLE`). */
export function isPreambleName(dialect: Dialect, name: string): boolean {
  return PREAMBLE[dialect].includes(name)
}
