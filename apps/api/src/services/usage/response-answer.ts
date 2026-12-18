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
 * Whether a stream stated the answer's finish: Anthropic's `message_delta` with a `stop_reason`, or
 * every OpenAI Chat choice the stream started reaching a `finish_reason`. A stream that stated it is
 * whole even when only its terminator (`message_stop`, `[DONE]`) is missing — the same reading every
 * translator makes before it calls a stream truncated (`translate/shared/stream-truncated.ts`). A
 * Responses stream states its finish only in its terminal event, so it has none here.
 */
export function createFinishWatch(dialect: Dialect) {
  let anthropicStop = false
  const started = new Set<number>()
  const finished = new Set<number>()
  return {
    saw(body: unknown, event: string | undefined): void {
      const payload = responseObject(body)
      if (payload === undefined) return
      if (dialect === "anthropic") {
        if ((payload.type ?? event) === "message_delta")
          anthropicStop ||= typeof responseObject(payload.delta)?.stop_reason === "string"
        return
      }
      if (dialect !== "openai-chat" || !Array.isArray(payload.choices)) return
      for (const entry of payload.choices) {
        const choice = responseObject(entry)
        if (choice === undefined) continue
        const index = typeof choice.index === "number" ? choice.index : 0
        started.add(index)
        const reason = choice.finish_reason
        if (typeof reason === "string" && reason.length > 0) finished.add(index)
      }
    },
    stated(): boolean {
      if (dialect === "anthropic") return anthropicStop
      // Every finished index was started first, so equal sizes mean every started one finished.
      return finished.size > 0 && finished.size === started.size
    },
  }
}
