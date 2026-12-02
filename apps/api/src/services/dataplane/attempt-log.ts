import type { Logger } from "../../logging/logger"
import { REDACTED, redactValue } from "../../logging/redact"
import { LOGGABLE_STOP_REASONS } from "../translate/shared/stop-reason"
import type { UpstreamReason } from "../usage/response-observer-types"
import type { SalvageDetail } from "../usage/response-salvage-loss"
import { loggableReason } from "../usage/response-terminal"
import type { AttemptOutcome } from "./attempt"
import { evidenceFields } from "./attempt-evidence"
import type { PeekCommit } from "./success-wall"

/**
 * The one line an operator reads when an attempt fails.
 *
 * Production read `status 502 failureKind server-error` and nothing else while a Claude-subscription
 * pool failed every request: the SDK's own "Failed to authenticate" and the classifier's
 * `claude-sdk:unclassified` never reached the log. So the line carries three more things —
 * `signal`, which rule classified the failure; `reason`, the router-authored sentence the client is
 * owed; and `upstreamMessage`, the provider's (or the SDK's) own complaint, scrubbed and then
 * bounded here (`scrubbedQuote`). The HTTP path redacts the message once already; the Agent-SDK
 * path does not, so this line cannot rely on it.
 */
export function logAttemptFailure(
  log: Logger | undefined,
  accountId: string,
  attempt: number,
  outcome: Extract<AttemptOutcome, { kind: "failure" }>,
  reasonMaxChars: number,
): void {
  log?.warn("upstream attempt failed", {
    accountId,
    attempt,
    status: outcome.failure.status,
    failureKind: outcome.failure.kind,
    signal: outcome.classification?.signal ?? outcome.upstreamSignal,
    // The request is refused, not the account: no amount of failing over or waiting changes it.
    ...(outcome.failure.requestAttributable === true ? { requestAttributable: true } : {}),
    reason: outcome.failure.message,
    upstreamMessage: scrubbedQuote(
      outcome.classification?.message ?? outcome.upstreamMessage,
      reasonMaxChars,
    ),
    // In-flight count, transport, model, upstream headers and scrub rules, where they apply (#509).
    ...evidenceFields(outcome.evidence),
  })
}

/**
 * Why the success peek let a `2xx` through, and how many bytes it read first (`success-wall.ts`).
 * A deciding event or the body's end is the normal case, at debug; anything else (a byte bound, the
 * hold, a keepalive, an unreadable frame) is where a wall behind it would reach the client as a
 * `200`, so it is an info line an operator can count.
 */
export function logPeekCommit(
  log: Logger | undefined,
  accountId: string,
  commit: { readonly trigger: PeekCommit; readonly bytes: number },
): void {
  const fields = { accountId, trigger: commit.trigger, bytes: commit.bytes }
  if (commit.trigger === "event" || commit.trigger === "ended")
    log?.debug("success peek committed", fields)
  else log?.info("success peek committed", fields)
}

/**
 * The one line an operator reads when a relayed stream ends in an upstream error (an in-stream
 * Codex refusal, a MiniMax in-body failure, a protocol error). `errorClass` is the closed signal
 * the usage row carries; `upstreamMessage` is the driver hook's reading of the upstream's words,
 * which never reaches a usage row. Diagnostic-bearing lines omit provider text entirely.
 */
export function logStreamFailure(
  log: Logger | undefined,
  accountId: string,
  errorClass: string | null,
  message: string | undefined,
  reasonMaxChars: number,
  /** The transport error that broke the stream, when no frame said why (10.17). */
  cause?: unknown,
  /** Event types the stream carried, by count — names only (`stream-cap.ts`, 12.8). */
  eventTypes?: Readonly<Record<string, number>>,
  /** Bounded terminal-frame diagnostics: malformation and scanned length, never frame content. */
  diagnostics?: {
    readonly malformed: boolean
    readonly scannedFrameLength: number | null
  } | null,
  salvage?: SalvageDetail | null,
): void {
  log?.warn("upstream stream failure", {
    accountId,
    errorClass,
    ...(eventTypes === undefined ? {} : { eventTypes }),
    ...(diagnostics?.malformed === true ? { malformed: true } : {}),
    ...(diagnostics?.scannedFrameLength == null
      ? {}
      : { scannedFrameLength: diagnostics.scannedFrameLength }),
    ...(salvage == null ? {} : { salvageLoss: salvage.loss }),
    ...(diagnostics == null ? { upstreamMessage: scrubbedQuote(message, reasonMaxChars) } : {}),
    ...(cause instanceof Error
      ? { transportError: scrubbedQuote(transportCause(cause), reasonMaxChars) }
      : {}),
  })
}

/**
 * A response the upstream ended short: it named a reason, or its stream just stopped. The event and
 * item kinds it carried are the only evidence of what it was doing. Names and counts, never content.
 * `upstreamReason` is the upstream's own reason when it is a known code, else a fixed marker, with
 * `upstreamReasonLength` for an unrecognized string (`response-terminal.ts`). Never its text.
 */
export function logIncomplete(
  log: Logger | undefined,
  accountId: string,
  reason: string | null,
  eventTypes?: Readonly<Record<string, number>>,
  upstream?: UpstreamReason | null,
  diagnostics?: { readonly malformed: boolean; readonly scannedFrameLength: number | null } | null,
): void {
  const fields = {
    accountId,
    reason: reason ?? "no-terminal-event",
    ...(upstream === undefined || upstream === null ? {} : { upstreamReason: upstream.reason }),
    ...(upstream?.length == null ? {} : { upstreamReasonLength: upstream.length }),
    ...(diagnostics?.malformed === true ? { malformed: true } : {}),
    ...(diagnostics?.scannedFrameLength == null
      ? {}
      : { scannedFrameLength: diagnostics.scannedFrameLength }),
    ...(eventTypes === undefined ? {} : { eventTypes }),
  }
  // A limit the upstream named is ordinary; a stream that just stopped is a fault.
  if (reason === null) log?.warn("upstream response incomplete", fields)
  else log?.info("upstream response incomplete", fields)
}

/**
 * A stop reason the translator could not map: a provider change, one line per occurrence. The reason
 * is logged as it is only when this build defines it (`LOGGABLE_STOP_REASONS`); any other string is
 * `<unrecognized>` with `stopReasonLength`, because an upstream may echo request text into it (#579).
 */
export function logUnrecognizedStopReason(
  log: Logger | undefined,
  accountId: string,
  provider: string,
  reason: string,
): void {
  const stop = loggableReason(reason, LOGGABLE_STOP_REASONS)
  log?.warn("upstream reported an unrecognized stop reason", {
    accountId,
    provider,
    stopReason: stop.reason,
    ...(stop.length === null ? {} : { stopReasonLength: stop.length }),
  })
}

/**
 * A success whose usage was never read (`usage/usage-unread.ts`). The row says that it happened.
 * This line says what the upstream sent instead: the terminal it reached and the event names it
 * streamed, counted. Names and counts only, never a payload. With no `reason` the usage was read,
 * out of an over-cap frame the scanner refused (`rebuildUsage`): the row has its counts, and this
 * line still names the loss, which is the only evidence of what the upstream malformed.
 */
export function logUsageUnread(
  log: Logger | undefined,
  accountId: string,
  reason: string | null,
  terminal: string,
  eventTypes?: Readonly<Record<string, number>>,
  /** What the first unreadable frame was lost to, when one was. */
  lostTo?: string | null,
  /** Why the salvage scanner could not read that frame, and its length: never its bytes. */
  salvage?: SalvageDetail | null,
  /** Bounded terminal-frame diagnostics, never frame text. */
  diagnostics?: {
    readonly malformed: boolean
    readonly scannedFrameLength: number | null
  } | null,
): void {
  log?.warn(reason === null ? "upstream frame unread, usage recovered" : "upstream usage unread", {
    accountId,
    ...(reason === null ? {} : { reason }),
    terminal,
    ...(lostTo === undefined || lostTo === null ? {} : { lostTo }),
    ...(salvage === undefined || salvage === null
      ? {}
      : { salvageLoss: salvage.loss, frameBytes: salvage.frameBytes }),
    ...(diagnostics?.malformed === true ? { malformed: true } : {}),
    ...(diagnostics?.scannedFrameLength == null
      ? {}
      : { scannedFrameLength: diagnostics.scannedFrameLength }),
    ...(eventTypes === undefined ? {} : { eventTypes }),
  })
}

/** `Name(CODE): message` — what broke a stream that carried no error frame of its own. */
function transportCause(error: Error): string {
  const code = "code" in error && typeof error.code === "string" ? `(${error.code})` : ""
  return `${error.name}${code}: ${error.message}`
}

/**
 * An upstream's own words for a log line: redacted before it is cut, so truncation cannot split a
 * credential below the length its pattern needs and leave a fragment for the logger to miss. Up to
 * `MAX_QUOTE_SCAN_CHARS` the whole text is redacted, so every credential is matched with its own
 * terminator and the words before a collapsed token survive. Past it, the scan ends at the last
 * whitespace before that mark: no credential's secret part spans whitespace (a Bearer/Basic gap
 * comes before its token, so a cut there drops the token whole), so none can straddle the scan's
 * end. A message with no whitespace at all in its first `MAX_QUOTE_SCAN_CHARS` is one token nothing
 * can safely be cut from, so only `…` is logged.
 */
function scrubbedQuote(text: string | undefined, maxChars: number): string | undefined {
  if (text === undefined) return undefined
  if (text.length <= MAX_QUOTE_SCAN_CHARS) {
    const scrubbed = redactValue(text)
    return scrubbed.length <= maxChars ? scrubbed : fitted(scrubbed, maxChars - 1, maxChars)
  }
  const end = lastWhitespaceBefore(text, MAX_QUOTE_SCAN_CHARS)
  return end > 0 ? fitted(redactValue(text.slice(0, end)), maxChars - 1, maxChars) : "…"
}

/** The index of the last whitespace character at or before `at`, or -1. A loop, not a regex. */
function lastWhitespaceBefore(text: string, at: number): number {
  for (let index = Math.min(at, text.length - 1); index > 0; index--) {
    if (WHITESPACE.test(text.charAt(index))) return index
  }
  return -1
}

const WHITESPACE = /\s/

/**
 * The first `keep` characters plus `…`, held within `maxChars` after the logger's own redaction
 * pass.
 * A cut never splits a `[REDACTED]` marker, and a cut that leaves a pattern to re-expand (a
 * `?token=` whose value the cut shortened) is moved back until the re-redacted text fits.
 */
function fitted(scrubbed: string, keep: number, maxChars: number): string {
  let at = keep
  for (let round = 0; round < FIT_ROUNDS && at > 0; round++) {
    const marker = scrubbed.lastIndexOf(REDACTED, at - 1)
    if (marker >= 0 && marker + REDACTED.length > at) at = marker
    const quoted = redactValue(`${scrubbed.slice(0, Math.max(0, at))}…`)
    if (quoted.length <= maxChars) return quoted
    at -= quoted.length - maxChars
  }
  return "…"
}

/**
 * How much of an upstream message is redacted for its log line. Sized like the default upstream
 * error-body and observation caps (64 KiB), which bound most messages; an Agent-SDK message is not
 * bounded by either, which is what the whitespace cut above is for.
 */
const MAX_QUOTE_SCAN_CHARS = 65_536
/** Attempts to pull a cut back until the re-redacted quote fits the bound. */
const FIT_ROUNDS = 4

/** An upstream's own words, cut to the configured length for a log line. */
export function bounded(text: string | undefined, maxChars: number): string | undefined {
  if (text === undefined || text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}
