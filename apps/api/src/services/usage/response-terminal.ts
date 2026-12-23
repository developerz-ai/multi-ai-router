import type { Dialect } from "@multi-ai-router/core"
import type { FailureClassification } from "../../providers/types"
import type { ResponseObservationFacts, UpstreamReason } from "./response-observer-types"
import { responseObject } from "./response-usage"

export function protocolFailure(signal: string): FailureClassification {
  return { kind: "server-error", status: 200, retryable: true, signal, rateLimit: null }
}
/**
 * The error an openai-chat body or chunk states on a choice rather than at the top: OpenRouter's
 * `200` for a generation that died mid-answer, with the partial text beside it.
 */
export function openAiChatChoiceError(
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (!Array.isArray(payload.choices)) return undefined
  for (const choice of payload.choices) {
    const error = responseObject(responseObject(choice)?.error)
    if (error !== undefined) return error
  }
  return undefined
}

export function readResponseTerminal(
  dialect: Dialect,
  body: unknown,
  event: string | undefined,
  diagnostics?: Pick<
    NonNullable<ResponseObservationFacts["diagnostics"]>,
    "malformed" | "scannedFrameLength"
  >,
): Pick<
  ResponseObservationFacts,
  "terminal" | "failure" | "incompleteReason" | "upstreamIncompleteReason" | "diagnostics"
> {
  const payload = responseObject(body)
  const type = payload?.type ?? event
  const diagnosticsMemo: NonNullable<ResponseObservationFacts["diagnostics"]> = {
    malformed: diagnostics?.malformed ?? false,
    scannedFrameLength: diagnostics?.scannedFrameLength ?? null,
  }
  const empty = {
    terminal: "none",
    failure: null,
    incompleteReason: null,
    upstreamIncompleteReason: null,
    diagnostics: diagnosticsMemo,
  } as const
  if (!payload) return empty
  const topError = responseObject(payload.error)
  if (
    (dialect === "openai-chat" &&
      (topError !== undefined || openAiChatChoiceError(payload) !== undefined)) ||
    (dialect === "anthropic" && type === "error" && topError !== undefined) ||
    (dialect === "openai-responses" && (type === "response.failed" || type === "error"))
  )
    return {
      ...empty,
      terminal: "explicit_error",
      failure: protocolFailure("protocol:explicit-error"),
      incompleteReason: null,
      diagnostics: diagnosticsMemo,
    }
  if (dialect === "anthropic" && type === "message_stop")
    return { ...empty, terminal: "completed", diagnostics: diagnosticsMemo }
  if (dialect === "openai-responses") {
    const response = responseObject(payload.response) ?? payload
    const status = response.status
    if (type === "response.failed" || status === "failed")
      return {
        ...empty,
        terminal: "explicit_error",
        failure: protocolFailure("protocol:response-failed"),
        incompleteReason: null,
        diagnostics: diagnosticsMemo,
      }
    if (type === "response.incomplete" || status === "incomplete") {
      const reason = responseObject(response.incomplete_details)?.reason
      return {
        terminal: "explicit_incomplete",
        failure: null,
        incompleteReason:
          reason === "max_output_tokens" || reason === "content_filter" ? reason : "unknown",
        upstreamIncompleteReason: loggableReason(reason),
        diagnostics: diagnosticsMemo,
      }
    }
    if (type === "response.completed" || status === "completed")
      return { ...empty, terminal: "completed", diagnostics: diagnosticsMemo }
  }
  return empty
}

/**
 * The incomplete reasons a log line may carry verbatim: the two OpenAI's Responses API documents for
 * `incomplete_details.reason`, and the ChatGPT Codex backend's own (`translate/shared/stop-reason.ts`,
 * `MAX_MESSAGES`). An allowlist, because an identifier-shaped word can still be private text.
 */
const KNOWN_REASONS: ReadonlySet<string> = new Set([
  "max_output_tokens",
  "content_filter",
  "max_messages",
])

/**
 * An upstream reason as log fields; by default its `incomplete_details.reason`, else the caller's
 * own allowlist (the stop reasons, `translate/shared/stop-reason.ts`). A known code is logged as it
 * is. Any other string is `<unrecognized>` with its length, so a window still shows that a new
 * reason arrived and how long it was, never what it said. A reason that is not a string is named by
 * its own marker, so absent and odd shapes stay apart.
 */
export function loggableReason(
  reason: unknown,
  known: ReadonlySet<string> = KNOWN_REASONS,
): UpstreamReason {
  if (reason === undefined) return { reason: "<absent>", length: null }
  if (reason === null) return { reason: "<null>", length: null }
  if (typeof reason !== "string") return { reason: "<non-string>", length: null }
  if (known.has(reason)) return { reason, length: null }
  return { reason: "<unrecognized>", length: reason.length }
}
