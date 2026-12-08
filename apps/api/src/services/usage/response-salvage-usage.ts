import { USAGE_SLOTS } from "./response-salvage-slots"

/**
 * Usage members are counters. A member whose canonical bytes outgrow this is a breakdown, not a
 * counter, and is dropped from the salvaged `usage` instead of failing the frame.
 *
 * Provenance: prod 2026-12-08 (v2.87.1), 759 Codex successes in 24 h on one account lost their
 * usage (`salvageLoss: over-budget`, frames 120–365 KB). The Codex backend now states
 * `response.usage.attribution.items` — a token breakdown per input item — so `usage` grows with the
 * conversation and alone outgrew the 64 KB salvage budget. Every counter a reader prices
 * (`input_tokens`, `*_tokens_details`, `cache_*`, Gemini's modality lists) is far below this.
 * Blast radius: a counter member larger than this would read as absent, never as zero.
 */
export const USAGE_MEMBER_MAX_BYTES = 4096

const QUOTE = 34
const BACKSLASH = 92
const OPEN_OBJECT = 123
const CLOSE_OBJECT = 125
const OPEN_ARRAY = 91
const CLOSE_ARRAY = 93
const COMMA = 44

/**
 * Wraps a slot sink so a `usage` object keeps only members of at most `maxMemberBytes` canonical
 * bytes. It reads canonical output (`response-salvage-canonical.ts`), so it only tracks strings and
 * nesting. One member is held at a time until its value closes, so what it holds is bounded by
 * `maxMemberBytes` and never reaches the slot budget. A value that is not an object passes through.
 */
export function usageMemberFilter(
  sink: (byte: number) => boolean,
  maxMemberBytes: number = USAGE_MEMBER_MAX_BYTES,
): (byte: number) => boolean {
  let mode: "start" | "object" | "pass" = "start"
  let depth = 0
  let inString = false
  let escaped = false
  let member: number[] = []
  let dropped = false
  let kept = 0
  let open = true
  const forward = (byte: number) => {
    if (open) open = sink(byte)
    return open
  }
  const flush = () => {
    if (!dropped && member.length > 0) {
      if (kept > 0) forward(COMMA)
      for (const byte of member) forward(byte)
      kept++
    }
    member = []
    dropped = false
  }
  return (byte) => {
    if (!open) return false
    if (mode === "start") {
      mode = byte === OPEN_OBJECT ? "object" : "pass"
      depth = byte === OPEN_OBJECT ? 1 : 0
      return forward(byte)
    }
    if (mode === "pass" || depth === 0) return forward(byte)
    if (!inString && depth === 1 && (byte === COMMA || byte === CLOSE_OBJECT)) {
      flush()
      if (byte === CLOSE_OBJECT) {
        depth = 0
        return forward(byte)
      }
      return open
    }
    if (inString) {
      if (escaped) escaped = false
      else if (byte === BACKSLASH) escaped = true
      else if (byte === QUOTE) inString = false
    } else if (byte === QUOTE) inString = true
    else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) depth++
    else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) depth--
    if (dropped) return open
    member.push(byte)
    if (member.length > maxMemberBytes) {
      dropped = true
      member = []
    }
    return open
  }
}

/** The sink a slot capture writes to: a usage slot drops its oversized members, any other is as is. */
export function slotSink(path: string, sink: (byte: number) => boolean): (byte: number) => boolean {
  return USAGE_SLOTS.includes(path) ? usageMemberFilter(sink) : sink
}
