import { z } from "zod"
import { FORCED_TOOL_UNMET } from "./failure-rules-request"
import type { Passthrough } from "./tools"

/**
 * What a completed turn owes a request whose `tool_choice` forced a call
 * (docs/idea/11-anthropic-agent-sdk.md §7 item 9).
 */

const answerSchema = z.looseObject({ stop_reason: z.string().nullish() })

const STOPPED_BEFORE_CALL: ReadonlySet<unknown> = new Set([
  "refusal",
  "max_tokens",
  "model_context_window_exceeded",
  "pause_turn",
])

/**
 * Whether a turn ended before the model could make its call. Not a model that ignored the force:
 * another Account would stop the same way, so the client gets the answer and its stop reason.
 */
export function stoppedBeforeCall(stopReason: unknown): boolean {
  return STOPPED_BEFORE_CALL.has(stopReason)
}

/**
 * Refuses a non-streaming turn that answered free prose where a call was forced, which would
 * otherwise be a silent downgrade. The turn is fully drained by now, so the captures are settled and
 * a throw is still a real status.
 *
 * Only a turn that *completed* is judged: one that ended in an upstream `error` frame comes back
 * under a `502` (`render/stream.ts`), and calling that "unmet" would misname a rate limit or a
 * crash. A streaming turn is not checked, a v1 scope decision rather than an impossibility.
 *
 * @throws the sentence the `forced-tool-unmet` row matches: retryable on another Account, never the
 * client's fault.
 */
export async function refuseUnmetForce(
  response: Response,
  passthrough: Passthrough | null,
): Promise<void> {
  if (response.status !== 200 || !passthrough?.required || passthrough.captures.length > 0) return
  const { stop_reason: stopReason } = answerSchema.parse(await response.clone().json())
  if (!stoppedBeforeCall(stopReason)) throw new Error(FORCED_TOOL_UNMET)
}
