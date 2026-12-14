import { describeError } from "@multi-ai-router/core"
import type { Logger } from "../../logging/logger"
import type { ClientRelease } from "../../providers/model-listing"
import { readJsonCapped } from "./capped-json"

/**
 * **The client release a model listing is gated on, looked up instead of pinned.**
 *
 * The Codex listing answers only the models the asking CLI release knows. A hand-pinned version
 * hid every model shipped after the pin (prod 2026-12-14: `0.171.0`, no `gpt-6.3-astra`) until a
 * bump and a release. The driver names where the latest release is published
 * (`ProviderModelListing.clientRelease`); this asks, once per `CLIENT_RELEASE_REFRESH_MINUTES` per
 * process, single-flighted.
 *
 * **Fail fast, no fallback.** A failed lookup is a failed listing: never a pinned default and never
 * the previous version past its window, because a stale version is exactly the silent "lists fewer
 * models" this replaced. Failing costs nothing a reader keeps: the catalog sweep keeps each
 * Account's catalog and `supported_models` (`refresh.ts`), and "Discover models" writes nothing and
 * shows the message. A failure is not remembered, so the next listing asks again — that is its exit.
 * Each one is a warn line (release, URL, seam, fix) and a
 * `router_client_release_lookups_total{outcome="failed"}` increment.
 *
 * Per process, not in Postgres: the sweep's tick and the console's button run on any replica, and a
 * free public GET an hour per replica costs less than a table to share it.
 */

export type ClientReleaseVersion =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly message: string }

export interface ClientReleaseLookup {
  version(release: ClientRelease): Promise<ClientReleaseVersion>
}

export interface ClientReleaseLookupDeps {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  /**
   * `CLIENT_RELEASE_TIMEOUT_SECONDS`, in ms. Its own bound, not `UPSTREAM_TIMEOUT_MS`: that one is
   * sized for inference (10 min), and a silent registry must not hold "Discover models" that long.
   */
  readonly timeoutMs: number
  /** `MODEL_LISTING_MAX_BYTES`: the npm `latest` document is about 4 KB. */
  readonly maxResponseBytes: number
  /** `CLIENT_RELEASE_REFRESH_MINUTES`, in milliseconds: how long one answer is used. */
  readonly refreshMs: number
  readonly now: () => Date
  readonly logger: Pick<Logger, "info" | "warn">
  /** `LOG_REASON_MAX_CHARS`: how much of a failure's cause chain one line and one message quote. */
  readonly reasonMaxChars: number
  /** `router_client_release_lookups_total`. Absent in a runtime without metrics. */
  readonly observe?: (release: string, outcome: "success" | "failed") => void
}

const SEAM = "client-release-lookup"

export function createClientReleaseLookup(deps: ClientReleaseLookupDeps): ClientReleaseLookup {
  const known = new Map<string, { readonly version: string; readonly atMs: number }>()
  const inflight = new Map<string, Promise<ClientReleaseVersion>>()

  async function ask(release: ClientRelease): Promise<ClientReleaseVersion> {
    let version: string
    try {
      version = await fetchVersion(deps, release)
    } catch (error) {
      const reason = describeError(error, deps.reasonMaxChars)
      const fix = `check that this router can reach ${release.url} (egress, DNS) and that it still answers a JSON body with a "version"; the next listing asks again`
      deps.logger.warn("client release lookup failed; the model listing gated on it fails", {
        release: release.name,
        url: release.url,
        seam: SEAM,
        reason,
        fix,
      })
      deps.observe?.(release.name, "failed")
      return {
        ok: false,
        message: `could not look up the latest ${release.name} release at ${release.url}: ${reason}`,
      }
    }
    const previous = known.get(release.url)?.version
    known.set(release.url, { version, atMs: deps.now().getTime() })
    deps.observe?.(release.name, "success")
    if (previous !== version)
      deps.logger.info("client release resolved", {
        release: release.name,
        version,
        ...(previous === undefined ? {} : { previous }),
      })
    return { ok: true, version }
  }

  return {
    version(release) {
      const cached = known.get(release.url)
      if (cached !== undefined && deps.now().getTime() - cached.atMs < deps.refreshMs)
        return Promise.resolve({ ok: true, version: cached.version })
      const pending = inflight.get(release.url)
      if (pending !== undefined) return pending
      const asking = ask(release).finally(() => inflight.delete(release.url))
      inflight.set(release.url, asking)
      return asking
    },
  }
}

/** Throws, naming what failed, on anything that is not a readable release version. */
async function fetchVersion(
  deps: ClientReleaseLookupDeps,
  release: ClientRelease,
): Promise<string> {
  const response = await deps.fetch(release.url, {
    headers: { accept: "application/json" },
    // The driver names the one host it trusts; a redirect elsewhere is a failure, never followed.
    redirect: "error",
    signal: AbortSignal.timeout(deps.timeoutMs),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`answered ${response.status}`)
  }
  const body = await readJsonCapped(response, deps.maxResponseBytes)
  if (!body.ok) throw new Error(`the body is ${body.reason}`)
  const version = release.read(body.value)
  if (version === null) throw new Error("the body names no release version this router can read")
  return version
}
