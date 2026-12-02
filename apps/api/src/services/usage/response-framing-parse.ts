import type { ObservationLoss } from "./response-framing"
import type { ObservationDiagnostics, ObservationLossSink } from "./response-framing-loss"
import type { MeasuredSalvage } from "./response-salvage-loss"

const encoder = new TextEncoder()

export function createFrameParser(
  input: ObservationLossSink & {
    readonly payload: (
      body: unknown,
      event: string | undefined,
      diagnostics?: ObservationDiagnostics,
    ) => void
    readonly done: () => void
    readonly skip?: { readonly data?: (text: string) => boolean }
  },
  sse: boolean,
) {
  return (text: string, name?: string, loss: ObservationLoss = "json") => {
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
      input.unavailableDiagnostics?.(loss, diagnostics, name)
      input.unavailable(loss, name)
      return
    }
    try {
      input.payload(body, name, undefined)
    } catch {
      input.unavailable(loss, name)
    }
  }
}

export function createSalvageSettler(
  input: ObservationLossSink & {
    readonly payload: (
      body: unknown,
      event: string | undefined,
      diagnostics?: ObservationDiagnostics,
    ) => void
    /** The usage a refused frame had already stated, read for usage alone (`rebuildUsage`). */
    readonly usage?: (body: unknown, event: string | undefined) => void
  },
  event: () => string | undefined,
) {
  /** `trailing` at end of stream: a frame with no blank line that does not close was cut. */
  return (scanner: MeasuredSalvage, loss: ObservationLoss = "salvage", eventName?: string) => {
    /** The byte count comes from the measured wrapper, so even a failed scan keeps its length. */
    const body = scanner.finish()
    const diagnostics: ObservationDiagnostics = {
      malformed: scanner.loss !== null || body === null,
      scannedFrameLength: scanner.scannedBytes > 0 ? scanner.scannedBytes : null,
    }
    if (body === null) {
      // The classification is deliberately withheld from the observer: the salvage dropped
      // evidence. The diagnostic still reaches it, so the warn line can report the frame length.
      input.unavailableDiagnostics?.(loss, diagnostics, eventName ?? event())
      if (scanner.loss === null) input.unavailable(loss, eventName ?? event())
      else
        input.unavailable(loss, eventName ?? event(), {
          loss: scanner.loss,
          frameBytes: scanner.scannedBytes,
        })
      const usage = scanner.usage()
      if (usage !== null) input.usage?.(usage, eventName ?? event())
      return
    }
    try {
      input.payload(body, eventName ?? event(), diagnostics)
    } catch {
      input.unavailable(loss, eventName ?? event())
    }
  }
}
