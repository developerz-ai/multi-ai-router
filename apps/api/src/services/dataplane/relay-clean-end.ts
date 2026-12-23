import type { ResponseObservationFacts } from "../usage/response-observer-types"

/** Salvage losses that say an over-cap body ended inside its object: it was cut. */
const CUT_SALVAGE: ReadonlySet<string> = new Set(["unclosed", "in-string"])

/**
 * What an inference body that ended **cleanly** proves beyond its own frames, read off the facts
 * the observer already gathered: never a second parse, never a byte changed (#742). A same-dialect
 * relay forwards the upstream's bytes whatever they are (non-negotiable 10), so this decides only
 * what the usage row says.
 *
 * - An SSE stream with no terminal event and no stated finish was truncated: the verdict the
 *   translated path records for the same fault (`relay-translate.ts`). A stream that stated its
 *   finish and lost only its terminator is whole, as every translator reads it. Evidence lost
 *   mid-stream may have been the ending itself, so only a stream cut inside its last frame is read.
 * - A JSON body that did not parse, or an over-cap one that ended inside its object, was cut.
 * - A `text/plain` body that is not a JSON answer, a whole JSON body without its dialect's answer
 *   container (`usage/response-answer.ts`), or a body with no bytes at all, answered nothing.
 *
 * Null when the body is whole, when its frames already gave a verdict, or when nothing can be told.
 */
export function cleanEndFault(
  facts: ResponseObservationFacts,
  contentType: string | null,
): "truncated" | "non-answer" | null {
  if (
    facts.failure !== null ||
    facts.terminal === "explicit_error" ||
    facts.terminal === "explicit_incomplete"
  )
    return null
  const media = contentType?.split(";", 1)[0]?.trim().toLowerCase()
  const lost = facts.unavailableReason ?? null
  if (media === "text/event-stream") {
    if (facts.terminal === "completed" || facts.finishStated === true) return null
    return lost === null || lost === "trailing" ? "truncated" : null
  }
  const unreadable =
    lost === "json" ||
    lost === "decode" ||
    (lost === "salvage" && CUT_SALVAGE.has(facts.unavailableSalvage?.loss ?? ""))
  if (media === "text/plain") return unreadable || facts.answerBody === false ? "non-answer" : null
  if (unreadable) return "truncated"
  return facts.answerBody === false ? "non-answer" : null
}
