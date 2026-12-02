import type { ObservationLoss } from "./response-framing"
import type { SalvageDetail } from "./response-salvage-loss"

/** Bounded frame diagnostics: malformation and scanned length, never frame or request content. */
export interface ObservationDiagnostics {
  readonly malformed: boolean
  readonly scannedFrameLength: number | null
}

/**
 * Error callbacks on a framing observer. Kept apart from the frame scanner so the scan state
 * machine stays under the repo's file-size ceiling; their contracts are unchanged.
 */
export interface ObservationLossSink {
  /** Evidence was lost, to what, in which SSE event (`event:` name), and why salvage failed. */
  readonly unavailable: (reason: ObservationLoss, event?: string, salvage?: SalvageDetail) => void
  /**
   * A terminal frame was lost and could not be read: why it was lost, plus malformation and
   * scanned-length diagnostics so over-cap or malformed frames are identified rather than silently
   * dropping usage. Optional: the success wall commits on loss and does not consume diagnostics.
   */
  readonly unavailableDiagnostics?: (
    reason: ObservationLoss,
    diagnostics: ObservationDiagnostics,
    event?: string,
  ) => void
}
