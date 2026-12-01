import type { ObservationDiagnostics, ObservationLossSink } from "./response-framing-loss"
import { createResponseSalvage } from "./response-salvage"
import { type MeasuredSalvage, measuredSalvage } from "./response-salvage-loss"

const LF = 10
const CR = 13
const SPACE = 32
const DATA_FIELD = [100, 97, 116, 97, 58] // "data:"
const encoder = new TextEncoder()

/**
 * Why a frame's evidence was lost: bytes that are not UTF-8, a frame that is not JSON, an over-cap
 * frame that ended but was not one closed object, a stream cut inside its last frame (small or
 * over-cap), or a body that is neither SSE nor JSON. Closed vocabulary, so it can go on a log line.
 */
export type ObservationLoss = "decode" | "json" | "salvage" | "trailing" | "content-type"

/**
 * Observes complete bounded frames independently of the already-forwarded byte stream.
 *
 * This runs on the shared event loop for every relayed chunk, so it never walks bytes in JS where a
 * native scan will do: line breaks are found with `indexOf`, a partial line is held as the chunk
 * slices that make it up and decoded once when it completes, and a JSON body is held as chunk
 * copies and concatenated once at `finish` (docs/idea/08-observability.md, "Observation cost").
 */
export function createResponseFraming(
  input: {
    readonly contentType: string | null
    readonly maximumBytes: number
    readonly payload: (
      body: unknown,
      event: string | undefined,
      diagnostics?: ObservationDiagnostics,
    ) => void
    readonly done: () => void
    /**
     * Frames the caller has no use for, decided before their bytes are decoded (by `event:` name)
     * or parsed (by the decoded `data` text). A skipped frame is counted, never held or reported.
     */
    readonly skip?: {
      readonly event?: (name: string) => boolean
      readonly data?: (text: string) => boolean
    }
  } & ObservationLossSink,
) {
  const media = input.contentType?.split(";", 1)[0]?.trim().toLowerCase()
  const sse = media === "text/event-stream"
  const json = media === "application/json" || media?.endsWith("+json") === true
  const decoder = new TextDecoder("utf-8", { fatal: true })
  // The pending partial SSE line, or the whole JSON body under the bound.
  let parts: Uint8Array[] = []
  let partBytes = 0
  let data: string[] = []
  let event: string | undefined
  let eventBytes = 0
  let dropping = false
  let skipping = false
  let pendingCR = false
  let ended = false
  // An over-cap frame is not dropped outright: its bytes stream through a bounded salvage scanner
  // that keeps only the shallow usage/terminal members (see response-salvage.ts).
  let salvage: MeasuredSalvage | null = null
  let salvageLineBytes = 0
  let salvageField: "pending" | "data" | "skip" = "pending"
  let salvageDataSeen = false
  let salvageSpace = false
  const parse = (text: string, name?: string, loss: ObservationLoss = "json") => {
    if (text === "[DONE]") {
      if (sse) input.done()
      else input.unavailable(loss)
      return
    }
    if (sse && input.skip?.data?.(text) === true) return
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      // A malformed frame still has a bounded length worth reporting. No frame text leaves here.
      const diagnostics: ObservationDiagnostics = {
        malformed: true,
        scannedFrameLength: encoder.encode(text).length || null,
      }
      input.unavailable(loss, name)
      input.unavailableDiagnostics?.(loss, diagnostics, name)
      return
    }
    input.payload(body, name, undefined)
  }
  const reset = () => {
    data = []
    event = undefined
    eventBytes = 0
    dropping = false
    skipping = false
    salvage = null
  }
  const takeLine = (): Uint8Array => {
    const [only] = parts
    const line = parts.length === 1 && only !== undefined ? only : concat(parts, partBytes)
    parts = []
    partBytes = 0
    return line
  }
  /** `trailing` at end of stream: a frame with no blank line that does not close was cut. */
  const settleSalvage = (
    scanner: MeasuredSalvage,
    loss: ObservationLoss = "salvage",
    eventName?: string,
  ) => {
    /** The byte count comes from the measured wrapper, so even a failed scan keeps its length. */
    const body = scanner.finish()
    const diagnostics: ObservationDiagnostics = {
      // A frame larger than the observation budget was not read in full, even when the scanner
      // rebuilt enough of it to classify. Only these two bounded facts leave this module.
      malformed:
        scanner.loss !== null || body === null || scanner.scannedBytes > input.maximumBytes,
      scannedFrameLength: scanner.scannedBytes > 0 ? scanner.scannedBytes : null,
    }
    if (body === null) {
      // The classification is deliberately withheld from the observer: the salvage dropped
      // evidence. The diagnostic still reaches it, so the warn line can report the frame length.
      input.payload(undefined, eventName ?? event, diagnostics)
      if (scanner.loss === null) input.unavailable(loss, eventName ?? event)
      else
        input.unavailable(loss, eventName ?? event, {
          loss: scanner.loss,
          frameBytes: scanner.scannedBytes,
        })
      return
    }
    input.payload(body, eventName ?? event, diagnostics)
  }
  /** SSE field handling while salvaging: only `data:` values reach the scanner, joined by LF. */
  const salvageRange = (
    scanner: MeasuredSalvage,
    bytes: Uint8Array,
    start: number,
    end: number,
  ) => {
    if (!sse) {
      scanner.pushChunk(bytes, start, end)
      return
    }
    let at = start
    while (at < end && salvageField === "pending") {
      const byte = bytes[at] ?? 0
      const index = salvageLineBytes++
      at++
      if (byte !== DATA_FIELD[index]) salvageField = "skip"
      else if (index === DATA_FIELD.length - 1) {
        salvageField = "data"
        salvageSpace = true
        if (salvageDataSeen) scanner.push(LF)
        salvageDataSeen = true
      }
    }
    if (at >= end) return
    salvageLineBytes += end - at
    if (salvageField !== "data") return
    if (salvageSpace) {
      salvageSpace = false
      if (bytes[at] === SPACE) at++
    }
    scanner.pushChunk(bytes, at, end)
  }
  const startSalvage = (): MeasuredSalvage => {
    const scanner = measuredSalvage(createResponseSalvage(input.maximumBytes))
    data.forEach((text, index) => {
      if (index > 0) scanner.push(LF)
      const bytes = encoder.encode(text)
      scanner.pushChunk(bytes, 0, bytes.length)
    })
    salvageDataSeen = data.length > 0
    salvageLineBytes = 0
    salvageField = "pending"
    data = []
    eventBytes = 0
    salvage = scanner
    return scanner
  }
  /** Adds `bytes[start, end)` to the current line; `own` copies a tail the caller may reuse. */
  const append = (bytes: Uint8Array, start: number, end: number, own: boolean) => {
    if (start === end) return
    if (salvage !== null) {
      salvageRange(salvage, bytes, start, end)
      return
    }
    // A discarded line still needs its length distinction at the next blank boundary.
    if (dropping || skipping) {
      partBytes += end - start
      return
    }
    if (partBytes + (end - start) + eventBytes > input.maximumBytes) {
      const held = parts
      parts = []
      partBytes = 0
      const scanner = startSalvage()
      for (const part of held) salvageRange(scanner, part, 0, part.length)
      salvageRange(scanner, bytes, start, end)
      return
    }
    const slice = bytes.subarray(start, end)
    parts.push(own ? slice.slice() : slice)
    partBytes += end - start
  }
  const consumeLine = () => {
    if (salvage !== null) {
      if (salvageLineBytes === 0) {
        settleSalvage(salvage)
        reset()
      }
      salvageLineBytes = 0
      salvageField = "pending"
      return
    }
    if (partBytes === 0) {
      if (!dropping && !skipping && data.length > 0) parse(data.join("\n"), event)
      reset()
      return
    }
    if (dropping || skipping) {
      parts = []
      partBytes = 0
      return
    }
    const bytes = partBytes
    let text: string
    try {
      text = decoder.decode(takeLine())
    } catch {
      input.unavailable("decode")
      dropping = true
      return
    }
    if (text.startsWith("data:")) {
      data.push(text.charCodeAt(5) === SPACE ? text.slice(6) : text.slice(5))
      eventBytes += bytes + 1
    } else if (text.startsWith("event:")) {
      event = text.slice(6).trimStart()
      eventBytes += bytes
      if (input.skip?.event?.(event) === true) {
        skipping = true
        data = []
        eventBytes = 0
      }
    }
    if (eventBytes > input.maximumBytes) startSalvage()
  }
  const observeSse = (chunk: Uint8Array) => {
    if (chunk.length === 0) return
    let from = 0
    if (pendingCR && chunk[0] === LF) from = 1
    pendingCR = false
    // CR is rare on the wire; its position is found once and reused until the scan passes it.
    let crAt = -2
    while (from < chunk.length) {
      if (crAt !== -1 && crAt < from) crAt = chunk.indexOf(CR, from)
      const lfAt = chunk.indexOf(LF, from)
      const lineEnd = crAt === -1 ? lfAt : lfAt === -1 ? crAt : Math.min(lfAt, crAt)
      if (lineEnd === -1) {
        append(chunk, from, chunk.length, true)
        return
      }
      append(chunk, from, lineEnd, false)
      consumeLine()
      from = lineEnd + 1
      if (chunk[lineEnd] === CR) {
        if (from === chunk.length) pendingCR = true
        else if (chunk[from] === LF) from++
      }
    }
  }
  /**
   * The upstream closed on a frame it never ended with a blank line. That is still a frame: the
   * translator's parser dispatches it (`relay-translate.ts`, `parser.flush()`), so a client can be
   * handed a completion whose usage this observer threw away. Read here the same way; only a frame
   * that is not whole JSON — a stream cut mid-frame — is lost evidence.
   */
  const finishSse = () => {
    if (salvage !== null) {
      settleSalvage(salvage, "trailing")
      return
    }
    const tail = partBytes > 0
    if (tail) consumeLine()
    // Completing the line can itself tip the frame over the bound and into the scanner.
    if (salvage !== null) settleSalvage(salvage, "trailing")
    else if (dropping) input.unavailable("decode", event)
    else if (!skipping && data.length > 0) parse(data.join("\n"), event, "trailing")
    else if (tail && !skipping) input.unavailable("trailing", event)
  }
  return {
    observe(chunk: Uint8Array) {
      if (ended) return
      if (!sse && !json) {
        input.unavailable("content-type")
        return
      }
      if (sse) observeSse(chunk)
      else append(chunk, 0, chunk.length, true)
    },
    finish() {
      if (ended) return
      ended = true
      if (json && salvage !== null) settleSalvage(salvage)
      else if (json && !dropping && partBytes > 0) {
        let text: string | undefined
        try {
          text = decoder.decode(takeLine())
        } catch {
          input.unavailable("decode")
        }
        if (text !== undefined) parse(text)
      } else if (!sse && !json) input.unavailable("content-type")
      else if (sse) finishSse()
      else if (dropping) input.unavailable("decode")
      parts = []
      partBytes = 0
      reset()
    },
    get retainedBytes() {
      return (dropping || skipping ? 0 : partBytes) + eventBytes + (salvage?.retainedBytes ?? 0)
    },
  }
}

function concat(parts: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}
