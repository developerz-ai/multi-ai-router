import type { EgressMode, ProviderId } from "@multi-ai-router/core"
import { USAGE_OUTCOME_SUCCESS } from "@multi-ai-router/core"
import { createAnsweredNames } from "../services/dataplane/served-models"
import type { UsageRecord } from "../services/usage"
import { bodySizeBucket } from "./body-size-bucket"
import { labelText } from "./label"
import type { RouterSeries } from "./series"

/** `path` on the overhead series, as the spec spells it. */
const EGRESS_PATH: Readonly<Record<EgressMode, string>> = {
  passthrough: "passthrough",
  translate: "translate",
  "agent-sdk": "agent_sdk",
  "claude-fast": "claude_fast",
}

/**
 * One usage record from the recorder's background drain, never from the request path. Every series
 * fed here is attempt-level, so a metric write can never sit between a client and its first token
 * (CLAUDE.md non-negotiable 8).
 */
export function createUsageObservations(
  s: RouterSeries,
  settleFailover: (record: UsageRecord) => void,
  upstreamTtfb: (record: UsageRecord) => void,
) {
  const answered = createAnsweredNames()
  const modelLabel = (record: UsageRecord): string => {
    if (record.model === null) return "unknown"
    return answered(record.model, record) ? labelText(record.model) : "other"
  }
  return function observeUsage(record: UsageRecord): void {
    // A preflight rejection reached no upstream and took no egress path: it has no provider to
    // attribute time to, and inventing one would put router-only failures on a provider's row.
    if (record.ingressDialect !== null && record.egressMode !== null) {
      const path = EGRESS_PATH[record.egressMode]
      const seconds = record.routerOverheadMs / 1_000
      s.overhead.observe({ ingress_dialect: record.ingressDialect, path }, seconds)
      // Parallel series: same sample, one extra bounded bucket. The classifier reads only a byte
      // count, never the body, session or credential. Fragmenting `overhead` instead would
      // undercount the budget gate, which selects its series by exact path label.
      s.overheadBySize.observe(
        {
          ingress_dialect: record.ingressDialect,
          path,
          body_size_bucket: bodySizeBucket(record.bodyBytes),
        },
        seconds,
      )
    }
    settleFailover(record)
    observeAttempt(s, record, modelLabel(record))
    upstreamTtfb(record)
  }
}

function observeAttempt(s: RouterSeries, record: UsageRecord, model: string): void {
  const provider = record.provider
  const accountId = record.accountId
  if (provider === null || accountId === null) return

  s.upstreamAttempts.inc({ provider, account_id: accountId, outcome: record.outcome })
  s.upstreamDuration.observe(
    { provider, account_id: accountId, streamed: String(record.streamed) },
    record.latencyMs / 1_000,
  )
  observeTokens(s, record, model, provider, accountId)
  s.costBasis.inc({
    provider,
    // Labelled with the requested model, not the upstream one: an operator deciding what to price
    // next needs the name their clients ask for.
    model,
    basis: record.costBasis,
  })
  if (record.outcome === USAGE_OUTCOME_SUCCESS) return
  s.upstreamErrors.inc({
    provider,
    account_id: accountId,
    // NULL means the upstream was never reached, which is a different failure from one it
    // answered with — the label keeps the two apart rather than folding both into `0`.
    status: record.httpStatus === null ? "none" : String(record.httpStatus),
    error_class: record.errorClass ?? record.outcome,
  })
}

function observeTokens(
  s: RouterSeries,
  record: UsageRecord,
  model: string,
  provider: ProviderId,
  accountId: string,
): void {
  const directions = [
    ["input", record.tokensIn],
    ["output", record.tokensOut],
    ["cache_read", record.cacheReadTokens],
    ["cache_creation", record.cacheWriteTokens],
  ] as const
  for (const [direction, count] of directions) {
    // Null is no measurement; a counter only ever adds what was measured.
    if (count === null || count <= 0) continue
    s.tokens.inc({ provider, account_id: accountId, model, direction }, count)
  }
}
