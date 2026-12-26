import type { Dialect } from "@multi-ai-router/core"
import type { FailureClassification, ResponseObservationDescriptor } from "../../providers/types"
import type { ObservationLoss } from "./response-framing"
import type { SalvageDetail } from "./response-salvage-loss"
import type { TokenCounts } from "./tokens"

/**
 * `contentFrames`: whether the `inspectPayload` hook needs content frames (deltas, block start/stop,
 * ping). Absent means it does, which keeps every frame parsed. Read per frame, so a getter may flip
 * it once the hook has seen what it needed.
 *
 * `lost`: told the SSE `event:` name of each frame whose evidence was lost (undefined when the frame
 * named none), so a diagnostic tally can say which frame a stream lost. Must not throw.
 */
export type ObservationDescriptor = ResponseObservationDescriptor & {
  readonly contentFrames?: "inspect" | "skip"
  readonly lost?: (event: string | undefined) => void
}
export interface ResponseObservationSpec {
  readonly dialect: Dialect
  readonly operation: "messages" | "count-tokens" | "embeddings"
  readonly contentType: string | null
  readonly maximumObservationBytes: number
  readonly descriptor?: ObservationDescriptor
  /**
   * Reads an error frame no driver hook read. Called on error frames only, so it costs no other frame
   * a parse. Absent: the protocol default, with nothing of what the upstream said.
   */
  readonly classifyError?: (payload: unknown) => FailureClassification
  /**
   * A tap on every frame the observer parses, called before usage and terminal are read. It lets
   * a caller that also classifies frames (the success-wall peek) ride on this one parse rather
   * than framing and parsing the same bytes a second time. Must not throw; a throw marks the
   * frame's evidence unavailable, as a malformed frame would.
   */
  readonly onPayload?: (payload: unknown, event: string | undefined) => void
}
export interface ResponseObservationFacts {
  readonly counts: TokenCounts
  readonly usageInvalid: boolean
  /**
   * The upstream stated a usage sample the reader accepted. False means the token counts are no
   * measurement at all, which is different from a measured zero (`usage-unread.ts`).
   */
  readonly usageStated: boolean
  /**
   * That sample came out of an over-cap frame the salvage scanner refused (`rebuildUsage`): the
   * counts stand, the frame's loss is still logged. Optional so a hand-built facts object stays valid.
   */
  readonly usageRecovered?: boolean
  /**
   * The dollars the upstream itself says it billed (`ResponseObservationDescriptor.reportedCost`),
   * or null when it stated none this driver trusts. Optional so a hand-built facts object stays
   * valid; the observer always states it.
   */
  readonly reportedCost?: number | null
  readonly evidenceUnavailable: boolean
  /**
   * What the first lost evidence was lost to, or null when none was. Optional so a hand-built facts
   * object stays valid; the observer always states it. For the "upstream usage unread" log line.
   */
  readonly unavailableReason?: ObservationLoss | null
  /**
   * Why the salvage scanner could not read the frame behind `unavailableReason`, and that frame's
   * `data` length, when the first loss was an over-cap frame. Optional, as above.
   */
  readonly unavailableSalvage?: SalvageDetail | null
  /** Diagnostics for the same first lost frame as `unavailableReason`. */
  readonly unavailableDiagnostics?: {
    readonly malformed: boolean
    readonly scannedFrameLength: number | null
  } | null
  readonly terminal: "none" | "completed" | "explicit_error" | "explicit_incomplete"
  /**
   * A stream frame stated the answer's finish (`response-answer.ts`, `createFinishWatch`), so a stream
   * missing only its terminator is still whole. Optional so a hand-built facts object stays valid.
   */
  readonly finishStated?: boolean
  /**
   * For a body that is not SSE and was parsed whole under the bound: whether it holds its
   * dialect's answer container (`response-answer.ts`); false for a body that ended with no bytes.
   * Null when no whole body was read — a stream, an over-cap body read only by the salvage scanner,
   * or one that did not parse. Optional, as above.
   */
  readonly answerBody?: boolean | null
  readonly failure: FailureClassification | null
  readonly incompleteReason: "max_output_tokens" | "content_filter" | "unknown" | null
  /**
   * Bounded terminal-frame diagnostics: malformation and scanned length only. Optional so a
   * hand-built facts object stays valid.
   */
  readonly diagnostics?: {
    readonly malformed: boolean
    readonly scannedFrameLength: number | null
  } | null
  /**
   * The upstream's own `incomplete_details.reason` as log fields (`response-terminal.ts`), so a
   * reason the mapping above calls `unknown` is still named on the log line. Optional so a
   * hand-built facts object stays valid.
   */
  readonly upstreamIncompleteReason?: UpstreamReason | null
  /**
   * The driver-supplied classification, when its `inspectPayload` answered non-null on a parsed
   * frame, else `classifyError`'s reading of an error frame. When set, `relay-terminal` reads this row's `signal` as the verdict's `errorClass`;
   * when null, the verdict keeps the protocol-default `upstream_protocol_error`. The classification
   * itself is the one passed to `health.recordFailure`, not a separate value.
   */
  readonly provider: FailureClassification | null
}
/**
 * An upstream reason fit for a log line: a known code, or a fixed marker. `length` is set only for
 * `<unrecognized>`: the length of the string that was not logged.
 */
export interface UpstreamReason {
  readonly reason: string
  readonly length: number | null
}
export interface ResponseObserver {
  observe(chunk: Uint8Array): void
  /** The same frozen facts until a frame changes them; cheap to call per chunk. */
  snapshot(): ResponseObservationFacts
  /** Live reads for a per-chunk check that needs no snapshot (relay: has a verdict landed?). */
  readonly terminal: ResponseObservationFacts["terminal"]
  readonly failure: ResponseObservationFacts["failure"]
  /**
   * Moves whenever the facts may have changed (a frame read, evidence lost, end of body); equal
   * revisions mean `snapshot()` returns the identical object.
   */
  readonly revision: number
  finish(): ResponseObservationFacts
  /** Retained wire bytes, for bounded-state diagnostics; never response contents. */
  readonly retainedBytes: number
}
