import type { UsageTotals } from "../../src/lib/api/usage"

/** Totals of a window with no traffic. No percentile was measured, so those are null and not 0. */
export const EMPTY_TOTALS: UsageTotals = {
  requests: 0,
  attempts: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costMetered: 0,
  costNotional: 0,
  latencyP50Ms: null,
  latencyP95Ms: null,
  routerOverheadP95Ms: null,
  ttfbP95Ms: null,
  unpriced: { attempts: null, since: "infinity" },
}
