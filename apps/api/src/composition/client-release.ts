import type { Env } from "../config/env"
import type { Logger } from "../logging/logger"
import type { RouterMetrics } from "../observability"
import { HTTP_DRIVERS } from "../providers"
import { type ClientReleaseLookup, createClientReleaseLookup } from "../services/models"

/**
 * The process's one client release lookup, shared by the catalog sweep and "Discover models": the
 * Codex CLI release its listing is gated on, looked up instead of pinned
 * (`services/models/client-release.ts`).
 */
export function createClientReleaseLookupFromEnv(
  env: Pick<
    Env,
    | "clientReleaseTimeoutSeconds"
    | "clientReleaseRefreshMinutes"
    | "modelListingMaxBytes"
    | "logReasonMaxChars"
  >,
  logger: Logger,
  metrics: Pick<RouterMetrics, "seedClientReleaseLookups" | "observeClientReleaseLookup">,
  now: () => Date,
): ClientReleaseLookup {
  // Each release's failed series exists at 0 from boot, so the first failure is an increase.
  metrics.seedClientReleaseLookups(
    HTTP_DRIVERS.flatMap((driver) => driver.modelListing?.clientRelease?.name ?? []),
  )
  return createClientReleaseLookup({
    fetch: (url, init) => fetch(url, init),
    timeoutMs: env.clientReleaseTimeoutSeconds * 1_000,
    maxResponseBytes: env.modelListingMaxBytes,
    refreshMs: env.clientReleaseRefreshMinutes * 60_000,
    reasonMaxChars: env.logReasonMaxChars,
    now,
    logger: logger.child({ component: "model-catalog" }),
    observe: (release, outcome) => metrics.observeClientReleaseLookup(release, outcome),
  })
}
