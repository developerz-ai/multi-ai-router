import type { ResponseSalvage } from "./response-salvage"

/**
 * Why `finish` returned null. Closed vocabulary, read from the scanner's own state, so it can go on a
 * log line without a byte of the frame (docs/idea/08-observability.md, "Usage unread"):
 *
 * - `empty`: no byte but whitespace was scanned.
 * - `not-object`: the first value was not an object.
 * - `unclosed`: the bytes ended inside the object, outside a string.
 * - `in-string`: the bytes ended inside a string.
 * - `trailing-bytes`: the object closed and more than whitespace followed it.
 * - `mismatched-close`: as `trailing-bytes`, but the root object was closed by `]`. A root closed by
 *   `]` with nothing after it is still read, as it always was: the scanner is not a validator.
 * - `over-budget`: evidence slots alone outgrew the retained-byte bound.
 * - `slot-unparseable`: the object closed, but a kept slot's bytes were not JSON.
 */
export type SalvageLoss =
  | "empty"
  | "not-object"
  | "unclosed"
  | "in-string"
  | "trailing-bytes"
  | "mismatched-close"
  | "over-budget"
  | "slot-unparseable"

/**
 * What the salvage scanner saw in an over-cap frame it could not read: why, and how many `data`
 * bytes it was handed. A reason and a length, never a byte of the frame, which may carry user data.
 */
export interface SalvageDetail {
  readonly loss: SalvageLoss
  readonly frameBytes: number
}

/** A scanner that also counts every byte it is handed, skipped or not. */
export interface MeasuredSalvage extends ResponseSalvage {
  readonly scannedBytes: number
}

/**
 * Counts what the framing hands the scanner, so a lost frame's line can say how long it was. Kept
 * outside the scanner's state machine: one addition per chunk, never per byte.
 */
export function measuredSalvage(scanner: ResponseSalvage): MeasuredSalvage {
  let scanned = 0
  return {
    push(byte) {
      scanned++
      scanner.push(byte)
    },
    pushChunk(bytes, start, end) {
      scanned += Math.max(0, end - start)
      scanner.pushChunk(bytes, start, end)
    },
    finish: () => scanner.finish(),
    usage: () => scanner.usage(),
    get loss() {
      return scanner.loss
    },
    get scannedBytes() {
      return scanned
    },
    get retainedBytes() {
      return scanner.retainedBytes
    },
  }
}
