import { TranslationStreamError } from "../translate/shared/stream-error"
import type { ResponseObservationFacts, UsageUnread } from "../usage"
import { UPSTREAM_INCOMPLETE } from "./attempt-failure"
import { logIncomplete, logStreamFailure, logUsageUnread } from "./attempt-log"
import type { AttemptRelay } from "./chain-relay-types"
import { DEFAULT_LOG_REASON_MAX_CHARS } from "./dispatcher-config"
import type { RelayVerdict } from "./relay-terminal"

/** The lines an operator reads once a relayed attempt has settled, beside its usage row. */
export function logRelaySettled(
  ctx: Pick<AttemptRelay, "log" | "reasonMaxChars">,
  accountId: string,
  settled: {
    readonly verdict: RelayVerdict
    readonly unread: UsageUnread | null
    readonly facts: ResponseObservationFacts
    readonly error: unknown
    readonly eventTypes: Readonly<Record<string, number>> | undefined
  },
): void {
  const { verdict, unread, facts, error, eventTypes } = settled
  const reasonMaxChars = ctx.reasonMaxChars ?? DEFAULT_LOG_REASON_MAX_CHARS
  if (unread !== null || facts.usageRecovered === true)
    logUsageUnread(
      ctx.log,
      accountId,
      unread,
      facts.terminal,
      eventTypes,
      facts.unavailableReason,
      facts.unavailableSalvage,
      facts.unavailableDiagnostics,
    )
  if (verdict.errorClass === UPSTREAM_INCOMPLETE)
    logIncomplete(
      ctx.log,
      accountId,
      facts.incompleteReason,
      eventTypes,
      facts.upstreamIncompleteReason,
      facts.diagnostics,
    )
  if (verdict.failure !== null)
    logStreamFailure(
      ctx.log,
      accountId,
      verdict.errorClass,
      facts.provider?.message,
      reasonMaxChars,
      error instanceof TranslationStreamError ? undefined : error,
      eventTypes,
      facts.terminal === "explicit_error" ? facts.diagnostics : facts.unavailableDiagnostics,
      facts.terminal === "explicit_error" ? null : facts.unavailableSalvage,
    )
  else if (error instanceof TranslationStreamError && facts.unavailableDiagnostics?.malformed)
    logStreamFailure(
      ctx.log,
      accountId,
      verdict.errorClass,
      undefined,
      reasonMaxChars,
      undefined,
      eventTypes,
      facts.unavailableDiagnostics,
      facts.unavailableSalvage,
    )
}
