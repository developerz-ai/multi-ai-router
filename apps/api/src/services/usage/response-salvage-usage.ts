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
const COLON = 58

/**
 * The member's key as canonical text (escapes already resolved by the canonicalizer, so `"\u0064"`
 * and `"d"` are one key), or null unless the member opens with a whole key and its colon.
 */
function keyOf(member: readonly number[]): string | null {
  if (member[0] !== QUOTE) return null
  let escaped = false
  for (let at = 1; at < member.length; at++) {
    const byte = member[at]
    if (escaped) escaped = false
    else if (byte === BACKSLASH) escaped = true
    else if (byte === QUOTE)
      return member[at + 1] === COLON ? String.fromCharCode(...member.slice(1, at)) : null
  }
  return null
}

/**
 * Wraps a slot sink so a `usage` object keeps only members of at most `maxMemberBytes` canonical
 * bytes. It reads canonical output (`response-salvage-canonical.ts`), so it only tracks strings and
 * nesting. One member is held at a time until its value closes, so what it holds is bounded by
 * `maxMemberBytes` and never reaches the slot budget. A value that is not an object passes through.
 *
 * A usage it cannot state truthfully is poisoned: nothing more is written, the slot stays unclosed
 * and reads as unparseable, so the usage is lost rather than wrong. That is an empty member position
 * (`{,`, `,,`, `,}`: dropping it would turn malformed JSON valid), a dropped member that does not
 * open with a whole key and colon (the same, and a key past the ceiling is no counter's), and a
 * dropped last copy of a key a kept member already used (`JSON.parse` keeps the last copy; a
 * later kept copy makes it current again).
 */
export function usageMemberFilter(
  sink: (byte: number) => boolean,
  maxMemberBytes: number = USAGE_MEMBER_MAX_BYTES,
): (byte: number) => boolean {
  let mode: "start" | "object" | "pass" | "poisoned" = "start"
  let depth = 0
  let inString = false
  let escaped = false
  let member: number[] = []
  let droppedKey: string | null | undefined
  let separators = 0
  const keptKeys = new Set<string>()
  let open = true
  const forward = (byte: number) => {
    if (open) open = sink(byte)
    return open
  }
  // Keys whose last copy so far was dropped after a kept one: stale unless a later copy is kept.
  const staleKeys = new Set<string>()
  /** Ends the member at a separator; false when the usage had to be poisoned. */
  const flush = (closing: boolean): boolean => {
    const dropped = droppedKey !== undefined
    const empty = !dropped && member.length === 0
    if ((empty && (!closing || separators > 0)) || droppedKey === null) {
      mode = "poisoned"
      return false
    }
    if (droppedKey !== undefined && keptKeys.has(droppedKey)) staleKeys.add(droppedKey)
    if (!dropped && !empty) {
      if (keptKeys.size > 0) forward(COMMA)
      for (const byte of member) forward(byte)
      const key = keyOf(member) ?? ""
      keptKeys.add(key)
      staleKeys.delete(key)
    }
    member = []
    droppedKey = undefined
    // Last copy wins, so staleness is only known once the object closes.
    if (closing && staleKeys.size > 0) {
      mode = "poisoned"
      return false
    }
    return true
  }
  return (byte) => {
    if (!open) return false
    if (mode === "poisoned") return true
    if (mode === "start") {
      mode = byte === OPEN_OBJECT ? "object" : "pass"
      depth = byte === OPEN_OBJECT ? 1 : 0
      return forward(byte)
    }
    if (mode === "pass" || depth === 0) return forward(byte)
    if (!inString && depth === 1 && (byte === COMMA || byte === CLOSE_OBJECT)) {
      const closing = byte === CLOSE_OBJECT
      if (!flush(closing)) return true
      if (!closing) {
        separators++
        return open
      }
      depth = 0
      return forward(byte)
    }
    if (inString) {
      if (escaped) escaped = false
      else if (byte === BACKSLASH) escaped = true
      else if (byte === QUOTE) inString = false
    } else if (byte === QUOTE) inString = true
    else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) depth++
    else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) depth--
    if (droppedKey !== undefined) return open
    member.push(byte)
    if (member.length > maxMemberBytes) {
      droppedKey = keyOf(member)
      member = []
    }
    return open
  }
}

/** The sink a slot capture writes to: a usage slot drops its oversized members, any other is as is. */
export function slotSink(path: string, sink: (byte: number) => boolean): (byte: number) => boolean {
  return USAGE_SLOTS.includes(path) ? usageMemberFilter(sink) : sink
}
