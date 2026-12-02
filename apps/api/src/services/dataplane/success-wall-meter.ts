import type { Dialect } from "@multi-ai-router/core"
import { isPreambleName } from "./success-wall-classify"

const LF = 10
const CR = 13
/** Enough of a line to read an `event:` name or the `type` a `data:` line opens with. */
const HEAD_BYTES = 256
const TYPE_AT_HEAD = /"type"\s*:\s*"([^"\\]{1,64})"/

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
      else if (name === undefined && text.startsWith("data:")) name = TYPE_AT_HEAD.exec(text)?.[1]
    }
    head = []
    lineBytes = 0
  }
  const currentIsPreamble = () => name !== undefined && isPreambleName(dialect, name)
  return {
    observe(chunk: Uint8Array): void {
      let from = 0
      while (from < chunk.length) {
        const lf = chunk.indexOf(LF, from)
        const end = lf === -1 ? chunk.length : lf
        if (head.length < HEAD_BYTES)
          head.push(...chunk.subarray(from, Math.min(end, from + HEAD_BYTES - head.length)))
        lineBytes += end - from
        frame += end - from
        if (lf === -1) return
        frame += 1
        endLine()
        from = lf + 1
      }
    },
    /** Bytes of frames read past as preamble, the one still arriving included. */
    preambleBytes: () => preamble + (currentIsPreamble() ? frame : 0),
  }
}
