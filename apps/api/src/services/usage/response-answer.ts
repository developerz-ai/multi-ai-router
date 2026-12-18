import type { Dialect } from "@multi-ai-router/core"
import { responseObject } from "./response-usage"

/**
 * The container each dialect puts its answer in. A body without it — a health envelope, a status
 * object — answered no model request, whatever its status said (slice 17 stream sweep). Its contents
 * may be empty; its absence is what says the body is not an answer.
 */
export const ANSWER_CONTAINER: Readonly<Record<Dialect, string>> = {
  anthropic: "content",
  "openai-chat": "choices",
  "openai-responses": "output",
}

/** Whether a whole, parsed response body holds its dialect's answer container. */
export function isAnswerBody(dialect: Dialect, body: unknown): boolean {
  return Array.isArray(responseObject(body)?.[ANSWER_CONTAINER[dialect]])
}

/**
 * Whether one parsed stream frame states the answer's finish: Anthropic's `message_delta` with a
 * `stop_reason`, or an OpenAI Chat choice with a `finish_reason`. A stream that stated one is whole
 * even when only its terminator (`message_stop`, `[DONE]`) is missing — the same reading every
 * translator makes before it calls a stream truncated (`translate/shared/stream-truncated.ts`). A
 * Responses stream states its finish only in its terminal event, so it has none here.
 */
export function statesFinish(dialect: Dialect, body: unknown, event: string | undefined): boolean {
  const payload = responseObject(body)
  if (payload === undefined) return false
  if (dialect === "anthropic") {
    if ((payload.type ?? event) !== "message_delta") return false
    return typeof responseObject(payload.delta)?.stop_reason === "string"
  }
  if (dialect !== "openai-chat" || !Array.isArray(payload.choices)) return false
  return payload.choices.some((choice) => {
    const reason = responseObject(choice)?.finish_reason
    return typeof reason === "string" && reason.length > 0
  })
}
