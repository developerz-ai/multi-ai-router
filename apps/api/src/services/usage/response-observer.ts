import { createFinishWatch, isAnswerBody } from "./response-answer"
import { responseFrameSkip } from "./response-frame-skip"
import { createResponseFraming } from "./response-framing"
import type { ObservationDiagnostics } from "./response-framing-loss"
import type {
  ResponseObservationFacts,
  ResponseObservationSpec,
  ResponseObserver,
} from "./response-observer-types"
import { protocolFailure, readResponseTerminal } from "./response-terminal"
import { readResponseUsage, responseObject, statedUsage } from "./response-usage"
import { ZERO_TOKENS } from "./tokens"

export function createResponseObserver(spec: ResponseObservationSpec): ResponseObserver {
  if (!Number.isSafeInteger(spec.maximumObservationBytes) || spec.maximumObservationBytes <= 0)
    throw new Error("response observation byte bound must be a positive integer")
  let counts = ZERO_TOKENS
  let usageInvalid = false
  let usageStated = false
  let usageRecovered = false
  let reportedCost: number | null = null
  let evidenceUnavailable = false
  let unavailableReason: ResponseObservationFacts["unavailableReason"] = null
  let unavailableSalvage: ResponseObservationFacts["unavailableSalvage"] = null
  let unavailableDiagnostics: ObservationDiagnostics | null = null
  let terminal: ResponseObservationFacts["terminal"] = "none"
  const finish = createFinishWatch(spec.dialect)
  let finishStated = false
  let answerBody: boolean | null = null
  let empty = true
  const sse = spec.contentType?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream"
  let failure: ResponseObservationFacts["failure"] = null
  let incompleteReason: ResponseObservationFacts["incompleteReason"] = null
  let diagnostics: ObservationDiagnostics | null = null
  let upstreamIncompleteReason: ResponseObservationFacts["upstreamIncompleteReason"] = null
  /** The first driver-supplied classification, kept separately so `relay-terminal` can read its signal. */
  let provider: ResponseObservationFacts["provider"] = null
  let finished = false
  // The relay reads facts after every chunk; they change only when a frame lands, so the frozen
  // copy is rebuilt only then.
  let cached: ResponseObservationFacts | null = null
  let revision = 0
  /** Every state change goes through here: the snapshot is rebuilt and the revision moves. */
  const changed = (): void => {
    cached = null
    revision += 1
  }
  const snapshot = (): ResponseObservationFacts => {
    cached ??= Object.freeze({
      counts: Object.freeze({ ...counts }),
      usageInvalid,
      usageStated,
      usageRecovered,
      reportedCost,
      evidenceUnavailable,
      unavailableReason,
      unavailableSalvage,
      unavailableDiagnostics,
      terminal,
      finishStated,
      answerBody,
      failure: failure === null ? null : Object.freeze({ ...failure }),
      incompleteReason,
      diagnostics,
      upstreamIncompleteReason,
      provider: provider === null ? null : Object.freeze({ ...provider }),
    })
    return cached
  }
  // Read off the usage object this parse already holds, and only for a driver that states one: no
  // frame is parsed for it. The latest figure stated wins; one the driver cannot trust is ignored.
  const readReportedCost = (body: unknown, event: string | undefined): number | undefined => {
    const read = spec.descriptor?.reportedCost
    if (read === undefined) return undefined
    const usage = responseObject(statedUsage(spec.dialect, body, event))
    return usage === undefined ? undefined : read(usage)
  }
  const framing = createResponseFraming({
    contentType: spec.contentType,
    maximumBytes: spec.maximumObservationBytes,
    skip: responseFrameSkip(spec),
    unavailable(reason, event, salvage) {
      evidenceUnavailable = true
      // The detail belongs to the first loss, as the reason does.
      if (unavailableReason === null) unavailableSalvage = salvage ?? null
      unavailableReason ??= reason
      spec.descriptor?.lost?.(event)
      changed()
    },
    unavailableDiagnostics(_reason, diag) {
      if (unavailableReason === null) {
        unavailableDiagnostics = diag
      }
      if (terminal === "none") diagnostics = diag
      changed()
    },
    // A refused over-cap frame's whole usage member: counted, while the frame itself stays lost.
    usage(body, event) {
      if (spec.operation === "count-tokens") return
      changed()
      const reading = readResponseUsage(spec.dialect, body, event, counts)
      if (reading.counts === counts) return
      usageStated = true
      usageRecovered = true
      counts = reading.counts
      usageInvalid ||= reading.invalid
      reportedCost = readReportedCost(body, event) ?? reportedCost
    },
    done: () => {
      changed()
      if (spec.dialect === "openai-chat" && terminal === "none") terminal = "completed"
    },
    payload(body, event, diag) {
      changed()
      spec.onPayload?.(body, event)
      if (spec.operation !== "count-tokens") {
        const reading = readResponseUsage(spec.dialect, body, event, counts)
        // A sample was read exactly when the reader returned a new reading rather than `counts`.
        usageStated ||= reading.counts !== counts
        counts = reading.counts
        usageInvalid ||= reading.invalid
        reportedCost = readReportedCost(body, event) ?? reportedCost
      }
      if (sse) {
        finish.saw(body, event)
        finishStated = finish.stated()
      }
      // A whole body parses with no diagnostics; the salvage scanner's shallow object has them.
      else if (diag === undefined) answerBody = isAnswerBody(spec.dialect, body)
      const observed = readResponseTerminal(spec.dialect, body, event, diag)
      const hooked = spec.descriptor?.inspectPayload?.(body, event) ?? null
      if (terminal === "explicit_error") {
        // A driver-classified refusal is an error frame; keep its diagnostic and leave the
        // classification to the driver's existing hook. Never add message text to the log line.
        return
      }
      const providerClassification =
        hooked ?? (observed.failure === null ? null : (spec.classifyError?.(body) ?? null))
      if (providerClassification !== null || observed.failure !== null) {
        const detected = providerClassification ?? observed.failure
        terminal = "explicit_error"
        diagnostics = diag ?? null
        // Persist only fixed bounded classification vocabulary, never provider messages.
        failure =
          detected === null
            ? null
            : {
                kind: detected.kind,
                status: detected.status,
                retryable: detected.retryable,
                signal: detected.signal,
                rateLimit: null,
              }
        // Retain the hook's verdict separately so `relay-terminal` can carry the bounded
        // `codex:stream-error:<code>` signal into the usage row's `errorClass`. Without this,
        // an in-stream Codex refusal would land on the protocol-default `upstream_protocol_error`
        // and a `codex:stream-error:invalid_prompt` would be lost.
        if (providerClassification !== null) {
          provider = { ...providerClassification }
        }
        incompleteReason = null
        upstreamIncompleteReason = null
      } else if (observed.terminal === "explicit_incomplete") {
        terminal = "explicit_incomplete"
        diagnostics = diag ?? null
        incompleteReason = observed.incompleteReason
        upstreamIncompleteReason = observed.upstreamIncompleteReason
      } else if (observed.terminal === "completed" && terminal === "none") {
        terminal = "completed"
        diagnostics = diag ?? null
      }
    },
  })
  return {
    observe(chunk) {
      if (chunk.byteLength > 0) empty = false
      if (!finished) framing.observe(chunk)
    },
    snapshot,
    get terminal() {
      return terminal
    },
    get failure() {
      return failure
    },
    get revision() {
      return revision
    },
    finish() {
      if (!finished) {
        changed()
        framing.finish()
        finished = true
        // No bytes at all is no answer in any dialect; a stream says so by its missing terminal.
        if (empty && !sse) answerBody = false
        if (
          spec.operation === "messages" &&
          sse &&
          spec.descriptor?.terminalPolicy === "require-completion" &&
          terminal === "none" &&
          !evidenceUnavailable
        ) {
          terminal = "explicit_incomplete"
          failure = protocolFailure("protocol:missing-completion")
          incompleteReason = "unknown"
        }
      }
      return snapshot()
    },
    get retainedBytes() {
      return framing.retainedBytes
    },
  }
}
