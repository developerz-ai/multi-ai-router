import type { Dialect } from "@multi-ai-router/core"
import { isPreambleName } from "./success-wall-classify"

const LF = 10
const CR = 13
const COLON = 58
/** Enough of a line to read an `event:` name. */
const HEAD_BYTES = 64

/**
 * Splits the bytes the success peek reads between its two bounds by SSE frame, in one pass over
 * each read's new bytes (never a rescan of a line still arriving: review of #632 found the old
 * comment check re-split a long line on every read, quadratic up to the preamble bound).
 *
 * A closed frame that decided nothing was read past, so it is preamble. The frame still arriving is
 * preamble too unless its `event:` line named something else: only a frame known to be the deciding
 * event is held to `maxBytes`. A name is learned from an `event:` line or, for a data-only frame, when
 * it closes and the framing reads it; nothing is guessed from a line's prefix, so member order
 * cannot matter. A frame whose name is not yet known is reported separately as pending, so the
 * caller can hold the preamble bound until it classifies. A closed frame containing comments but no
 * event or data fields is a keepalive.
 */
export function createFrameMeter(dialect: Dialect) {
  let preamble = 0
  let frame = 0
  let name: string | undefined
  let head: number[] = []
  let lineBytes = 0
  let comment = false
  let commentPending = false
  let eventOrData = false
  const decoder = new TextDecoder()
  const endLine = () => {
    let end = head.length
    if (head[end - 1] === CR) end -= 1
    if (end === 0 && lineBytes <= 1) {
      preamble += frame
      frame = 0
      name = undefined
      // A keepalive commits only once its whole comment frame is closed. A partial line that merely
      // starts with `:` is not a frame yet; the next read may carry the wall behind it.
      comment ||= commentPending && !eventOrData
      commentPending = false
      eventOrData = false
    } else if (head[0] === 101 /* e */ || head[0] === 100 /* d */) {
      const text = decoder.decode(Uint8Array.from(head.slice(0, end)))
      if (text === "event" || text.startsWith("event:")) {
        eventOrData = true
        name = text.slice(6).trim()
      } else if (text === "data" || text.startsWith("data:")) eventOrData = true
    }
    head = []
    lineBytes = 0
  }
  return {
    /**
     * Meters one read. Returns, for each frame it ends, the offset just past it and the preamble
     * bytes at that point, so the caller can hold the preamble bound in frame order.
     */
    observe(chunk: Uint8Array): { readonly offset: number; readonly preamble: number }[] {
      const ends: { offset: number; preamble: number }[] = []
      // Report a comment only for the read that closed it. A comment completed in a prior read has
      // already been acted on; it must not commit a later read that carries the real deciding frame.
      comment = false
      let from = 0
      while (from < chunk.length) {
        if (lineBytes === 0 && chunk[from] === COLON) commentPending = true
        const lf = chunk.indexOf(LF, from)
        const end = lf === -1 ? chunk.length : lf
        if (head.length < HEAD_BYTES)
          head.push(...chunk.subarray(from, Math.min(end, from + HEAD_BYTES - head.length)))
        lineBytes += end - from
        frame += end - from
        if (lf === -1) return ends
        frame += 1
        const blank = lineBytes === 0 || (lineBytes === 1 && head[0] === CR)
        endLine()
        from = lf + 1
        if (blank) ends.push({ offset: from, preamble })
      }
      return ends
    },
    /** Bytes read past as preamble: closed frames, and the one arriving unless named otherwise. */
    preambleBytes: () =>
      preamble + (name === undefined || isPreambleName(dialect, name) ? frame : 0),
    /** Bytes of the in-flight frame whose classification is still pending (no `event:` name yet). */
    pendingBytes: () => (name === undefined ? frame : 0),
    /** A keepalive comment frame closed in what was read, not a partial line. */
    sawComment: () => comment,
  }
}

/**
 * Hands the chunk to the framing one frame at a time, holding the preamble bound at each frame end:
 * a preamble past its bound commits before any later frame of the same read is classified, so the
 * verdict does not depend on where the reads split (review of #632).
 */
export function observeInFrameOrder<V>(
  chunk: Uint8Array,
  framing: { observe(chunk: Uint8Array): void },
  meter: ReturnType<typeof createFrameMeter> | undefined,
  preambleMaxBytes: number | undefined,
  current: () => V | undefined,
  capped: V,
): V | undefined {
  if (meter === undefined) {
    framing.observe(chunk)
    return current()
  }
  let from = 0
  for (const end of meter.observe(chunk)) {
    framing.observe(chunk.subarray(from, end.offset))
    from = end.offset
    if (current() !== undefined) return current()
    if (preambleMaxBytes !== undefined && end.preamble > preambleMaxBytes) return capped
  }
  if (from < chunk.length) framing.observe(chunk.subarray(from))
  return current()
}
