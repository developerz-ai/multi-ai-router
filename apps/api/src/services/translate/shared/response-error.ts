import type { Dialect } from "@multi-ai-router/core"
import { openAiChatChoiceError } from "../../usage/response-terminal"
import { translateUpstreamError } from "./errors"
import { isRecord } from "./is-record"
import type { TranslatedResponse } from "./response"

/** Match the upstream terminal observer's structural error criteria without inventing HTTP status. */
export function translatedResponseError(
  body: unknown,
  ingress: Dialect,
  egress: Dialect,
): TranslatedResponse | null {
  const payload = isRecord(body) ? body : null
  if (!payload) return null
  const failed = statedFailure(payload, egress)
  if (failed === null) return null
  // 502 selects the ingress server-error vocabulary only; the caller keeps the received HTTP status.
  return { body: translateUpstreamError(failed, 502, ingress), unrecognizedStopReason: null }
}

/** The envelope the failure is read from, or `null` for an answer. */
function statedFailure(
  payload: Readonly<Record<string, unknown>>,
  egress: Dialect,
): Readonly<Record<string, unknown>> | null {
  if (egress === "openai-chat") return openAiChatFailure(payload)
  const failed =
    egress === "anthropic"
      ? payload.type === "error" && isRecord(payload.error)
      : payload.type === "error" ||
        payload.type === "response.failed" ||
        payload.status === "failed"
  return failed ? payload : null
}

/**
 * The upstream failure an openai-chat body or chunk states, as the envelope to read it from, or
 * `null`: an `error` member that is an object or a string, at the top or on a choice.
 * `"error": null` is a compatible vendor stating "no error" beside real content, so it is not one —
 * `"error" in payload` would end a healthy stream.
 */
export function openAiChatFailure(
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | null {
  if (isRecord(payload.error) || typeof payload.error === "string") return payload
  const error = openAiChatChoiceError(payload)
  return error === undefined ? null : { error }
}
