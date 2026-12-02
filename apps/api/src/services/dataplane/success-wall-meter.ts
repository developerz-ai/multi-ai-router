import type { Dialect } from "@multi-ai-router/core"
import { isPreambleName } from "./success-wall-classify"

const LF = 10
const CR = 13
/** Enough of a line to read an `event:` name or the `type` a `data:` line opens with. */
const HEAD_BYTES = 256
/** The root `type` a `data:` line opens with: the first member, as every Responses event writes it. */
const TYPE_AT_HEAD = /^data:\s?\{\s*"type"\s*:\s*"([^"\\]{1,64})"/

/**
 * Splits the bytes the success peek reads between the two bounds, by SSE frame boundary rather than
 * by chunk: a preamble frame's bytes count toward the preamble bound **while it is still arriving**,
 * known from its `event:` line (or, with none, the `type` its `data:` opens with), and the deciding
 * event's bytes only from the blank line that ended the frame before it. Review of #632: charging
 * by chunk committed an 80 KiB `response.created` split across reads as `cap` before it closed, and
 * charged the start of an `error` frame to the preamble when one chunk carried both.
 */
export function createFrameMeter(dialect: Dialect) {
  let preamble = 0
  let frame = 0
  let name: string | undefined
  let head: number[] = []
  let lineBytes = 0
  const decoder = new TextDecoder()
  const endLine = () => {
    let end = head.length
    if (head[end - 1] === CR) end -= 1
    if (lineBytes === 0 || (lineBytes === 1 && end === 0)) {
      if (name !== undefined && isPreambleName(dialect, name)) preamble += frame
      frame = 0
      name = undefined
    } else {
      const text = decoder.decode(Uint8Array.from(head.slice(0, end)))
      if (text.startsWith("event:")) name = text.slice(6).trim()
      else nameFromData()
    }
    head = []
    lineBytes = 0
  }
  /** A data-only frame is named by the `type` its buffered head opens with, before the line ends. */
  function nameFromData(): void {
    if (name !== undefined || head.length === 0) return
    name = TYPE_AT_HEAD.exec(decoder.decode(Uint8Array.from(head)))?.[1]
  }
  const currentIsPreamble = () => name !== undefined && isPreambleName(dialect, name)
  return {
    /**
     * Meters one chunk. Returns, for each frame the chunk ends, the offset just past it and the
     * preamble bytes at that point, so the caller can hold the preamble bound in frame order.
     */
    observe(chunk: Uint8Array): { readonly offset: number; readonly preamble: number }[] {
      const ends: { offset: number; preamble: number }[] = []
      let from = 0
      while (from < chunk.length) {
        const lf = chunk.indexOf(LF, from)
        const end = lf === -1 ? chunk.length : lf
        if (head.length < HEAD_BYTES)
          head.push(...chunk.subarray(from, Math.min(end, from + HEAD_BYTES - head.length)))
        lineBytes += end - from
        frame += end - from
        if (lf === -1) {
          nameFromData()
          return ends
        }
        frame += 1
        const blank = lineBytes === 0 || (lineBytes === 1 && head[0] === CR)
        endLine()
        from = lf + 1
        if (blank) ends.push({ offset: from, preamble })
      }
      return ends
    },
    /** Bytes of frames read past as preamble, the one still arriving included. */
    preambleBytes: () => preamble + (currentIsPreamble() ? frame : 0),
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
  if (meter === undefined || preambleMaxBytes === undefined) {
    framing.observe(chunk)
    return current()
  }
  let from = 0
  for (const end of meter.observe(chunk)) {
    framing.observe(chunk.subarray(from, end.offset))
    from = end.offset
    if (current() !== undefined) return current()
    if (end.preamble > preambleMaxBytes) return capped
  }
  if (from < chunk.length) framing.observe(chunk.subarray(from))
  return current()
}
