import { type Dialect, isRouterError, type ProviderPriceCeiling } from "@multi-ai-router/core"
import type { AccountRow } from "@multi-ai-router/db"
import {
  accountLevelReading,
  type DriverAccount,
  type FailureClassification,
  httpDriver,
  type RateLimitSignal,
  type UpstreamFailureKind,
} from "../../providers"
import { UpstreamAdmissionRefused } from "../../providers/upstream-admission"
import { type FetchLike, routableStandIn, runAttempt, upstreamUrl } from "../dataplane"
import { attemptDeadline } from "../dataplane/attempt"
import { bounded } from "../dataplane/attempt-log"
import { withProviderPreferences } from "../dataplane/body/provider-preferences"
import type { BillingRule } from "../routing"
import { collectResponsesStream } from "../translate"
import { createResponseObserver } from "../usage"
import type { TestNowServiceDeps } from "./test-now"
import { probeBody } from "./test-now-body"

const NO_SDK_PROBE = "this router has no Agent-SDK test probe configured"

export interface ProbeRules {
  /** A test is billed like any request, so a model the account may not be billed for is not asked. */
  readonly billingRule?: BillingRule | undefined
  /**
   * `provider.max_price` on the wire, as on a client's request: the rule lets a model through when its
   * price is not known here, and then OpenRouter is the one to refuse it. Every completion the router
   * asks for by itself is this one request: Test now, the recovery probe, the idle sweep, the cooldown
   * re-check and the discovery of unlisted models.
   */
  readonly priceCeiling?: ProviderPriceCeiling | undefined
}

export interface ProbeOutcome {
  readonly admissionRefused?: true
  readonly ok: boolean
  readonly message: string
  /** Raw upstream text, for the log only. Never rendered into the response. */
  readonly detail?: string
  readonly failureKind?: UpstreamFailureKind
}

export async function runSdkProbe(
  deps: TestNowServiceDeps,
  account: AccountRow,
  model: string,
  fold: (signal: RateLimitSignal) => void,
  beforeBackgroundUpstreamStart?: () => Promise<void>,
  cancelled?: AbortSignal,
): Promise<ProbeOutcome> {
  if (deps.sdkProbe === undefined) return { ok: false, message: NO_SDK_PROBE }
  const configDir = account.configDir?.trim()
  if (configDir === undefined || configDir.length === 0) {
    return {
      ok: false,
      message: `account ${account.id} has no config directory — nothing to test yet`,
    }
  }

  // The deadline bounds the wait for a subprocess slot as well as the turn itself: the probe shares
  // the dispatch path's ceiling (`claude-sdk/test-probe.ts`), so a saturated replica answers "at the
  // ceiling" rather than queueing a button press behind live traffic indefinitely.
  let result: Awaited<ReturnType<NonNullable<TestNowServiceDeps["sdkProbe"]>["run"]>>
  try {
    result = await deps.sdkProbe.run({
      accountId: account.id,
      configDir,
      model,
      signal: attemptDeadline(deps.timeoutMs, cancelled),
      ...(beforeBackgroundUpstreamStart === undefined ? {} : { beforeBackgroundUpstreamStart }),
    })
  } catch (error) {
    if (!(error instanceof UpstreamAdmissionRefused)) throw error
    return {
      ok: false,
      admissionRefused: true,
      message: "background account admission was declined",
    }
  }

  // The turn is already billed and the SDK already volunteered this account's window state, so the
  // readings are folded in exactly as the dispatch path folds them
  // (`services/dataplane/sdk-attempt.ts`). Without this the console's quota windows stayed empty
  // until real traffic happened to route through the account — which is backwards for the button
  // whose entire job is answering "how is this account doing".
  //
  // Oldest first, so the last event of the turn is the one that stands. **Both stores, not one:**
  // `quota.ingest` accumulates the per-account windows, and the resulting signal then goes to the
  // health store — which is what the console and routing actually read (`availability.ts` builds
  // its view from a health snapshot). Ingesting without folding leaves the reading in a store
  // nothing renders, which is the shape this bug took the first time.
  if (deps.quota !== undefined) {
    const now = deps.now()
    let latest: RateLimitSignal | null = null
    // `?? []` because the probe is an injected dependency: a non-conforming one should fold
    // nothing, never throw on the button's own path.
    for (const info of result.rateLimitInfos ?? []) {
      const snapshot = deps.quota.ingest(account.id, info, now)
      if (snapshot !== null) latest = snapshot.signal
    }
    if (latest !== null) fold(latest)
  }

  return {
    ok: result.ok,
    message: result.message,
    ...(result.reasonDetail === undefined ? {} : { detail: result.reasonDetail }),
    ...(result.failureKind === undefined ? {} : { failureKind: result.failureKind }),
  }
}

export async function runHttpProbe(
  deps: TestNowServiceDeps,
  call: FetchLike,
  account: AccountRow,
  requestedModel: string,
  fold: (signal: RateLimitSignal) => void,
  beforeBackgroundUpstreamStart?: () => Promise<void>,
  bounds: { readonly signal?: AbortSignal; readonly deadlineMs?: number } = {},
): Promise<ProbeOutcome> {
  const driver = httpDriver(account.provider)
  if (driver === null) {
    return { ok: false, message: `provider "${account.provider}" is not served over HTTP` }
  }

  const driverAccount: DriverAccount = {
    id: account.id,
    provider: account.provider,
    baseUrl: account.baseUrl,
    dialect: account.dialect,
    modelAliases: account.modelAliases,
  }
  const dialect = driver.resolveDialect(driverAccount)
  const upstreamModel = driver.mapModelAlias(driverAccount, requestedModel)
  const refusal = deps.billingRule?.(account, upstreamModel) ?? null
  if (refusal !== null) return { ok: false, message: refusal }

  let url: URL
  try {
    url = upstreamUrl(driver, driverAccount, dialect)
  } catch (error) {
    return { ok: false, message: messageOf(error) }
  }

  const routable = routableStandIn(account, driverAccount)
  const responsesEgress = driver.resolveResponsesEgress(driverAccount)
  // A surface that answers only as SSE gets the probe the dispatch path sends it
  // (`dataplane/dispatch.ts`): asked for a stream, and read as one whatever its `content-type`.
  const forcedStream = dialect === "openai-responses" && responsesEgress.requireStream

  const body = probeBody(
    dialect,
    upstreamModel,
    driver.resolveChatCeiling(driverAccount),
    responsesEgress,
  )

  const outcome = await runAttempt({
    plan: { account: routable, driver, dialect, url, upstreamModel },
    method: "POST",
    // There is no client to inherit a `content-type` from, and a strict upstream will not guess:
    // z.ai refused every probe with `400 Input should be a valid dictionary` (prod, 2026-10-18).
    clientHeaders: new Headers({ "content-type": "application/json" }),
    body:
      deps.priceCeiling !== undefined && driver.acceptsProviderPreferences?.(driverAccount) === true
        ? withProviderPreferences(body, null, deps.priceCeiling)
        : body,
    ...(forcedStream ? { accept: "text/event-stream" } : {}),
    fetch:
      beforeBackgroundUpstreamStart === undefined
        ? call
        : // `init` carries the account's egress proxy: dropping it sends the probe around it.
          async (request, init) => {
            await beforeBackgroundUpstreamStart()
            request.signal.throwIfAborted()
            return call(request, init)
          },
    cipher: deps.cipher,
    timeoutMs: Math.min(deps.timeoutMs, bounds.deadlineMs ?? deps.timeoutMs),
    ...(bounds.signal === undefined ? {} : { signal: bounds.signal }),
  })

  // Folded as the SDK half folds its readings: a provider-reported reset must reach the health store
  // routing reads, or the router's own recovery probe (`dataplane/recovery-probe.ts`) re-tests a
  // window the provider already said is closed. That probe's `fold` defers it past its verdict.
  // A limit that is one model's own is folded as a reading, never as the account's wall.
  if (outcome.kind !== "admission-refused") {
    const reading = accountLevelReading(outcome.rateLimit, {
      driver,
      upstreamModel,
      classification: outcome.kind === "failure" ? outcome.classification : null,
    })
    if (reading !== null) fold(reading)
  }

  if (outcome.kind === "success") {
    // Never relayed anywhere — this call has no client. Draining it is hygiene, not a translation.
    const raw = await outcome.response.arrayBuffer().catch(() => null)
    const streamed =
      forcedStream ||
      outcome.response.headers.get("content-type")?.includes("text/event-stream") === true
    // A refusal can ride a 200, in a Codex stream or a MiniMax envelope. The relay's own observer
    // and the driver's hook read it, so a probe and a client's request reach one verdict.
    const refusal = raw === null ? null : refusalIn(raw, dialect, driver, streamed)
    if (refusal !== null) return refusedProbe(deps, refusal)
    if (streamed && dialect === "openai-responses") {
      // A forced stream (`ResponsesEgressRules.requireStream`) answers 200 before it has answered
      // anything; only its terminal event says whether the turn actually completed.
      const final = raw === null ? null : collectResponsesStream(new Uint8Array(raw))
      if (final === null || final.status === "failed") {
        return {
          ok: false,
          message: "upstream stream ended without a completed response",
          failureKind: "server-error",
        }
      }
    }
    return { ok: true, message: `upstream answered ${outcome.response.status}` }
  }

  if (outcome.kind === "admission-refused") {
    return {
      ok: false,
      admissionRefused: true,
      message: "test attempt unavailable: admission was declined before provider dispatch",
    }
  }

  // What the upstream itself said — already scrubbed of this account's credential by `runAttempt`,
  // bounded to the configured length, and for the log line only (`ProbeOutcome.detail`).
  const upstreamMessage =
    deps.reasonMaxChars === undefined
      ? undefined
      : bounded(outcome.classification?.message, deps.reasonMaxChars)
  return {
    ok: false,
    message: outcome.classification?.signal ?? `upstream attempt failed (${outcome.failure.kind})`,
    ...(outcome.classification?.kind === undefined
      ? {}
      : { failureKind: outcome.classification.kind }),
    ...(upstreamMessage === undefined || upstreamMessage.length === 0
      ? {}
      : { detail: upstreamMessage }),
  }
}

/** The whole body is already in hand, so the observation bound is its own length. */
function refusalIn(
  raw: ArrayBuffer,
  dialect: Dialect,
  driver: NonNullable<ReturnType<typeof httpDriver>>,
  streamed: boolean,
): FailureClassification | null {
  const observer = createResponseObserver({
    dialect,
    operation: "messages",
    contentType: streamed ? "text/event-stream" : "application/json",
    maximumObservationBytes: raw.byteLength + 1,
    ...(driver.responseObservation === undefined ? {} : { descriptor: driver.responseObservation }),
  })
  observer.observe(new Uint8Array(raw))
  return observer.finish().provider
}

function refusedProbe(deps: TestNowServiceDeps, refusal: FailureClassification): ProbeOutcome {
  const detail =
    deps.reasonMaxChars === undefined ? undefined : bounded(refusal.message, deps.reasonMaxChars)
  return {
    ok: false,
    message: refusal.signal,
    failureKind: refusal.kind,
    ...(detail === undefined || detail.length === 0 ? {} : { detail }),
  }
}

function messageOf(error: unknown): string {
  if (isRouterError(error)) return error.message
  return error instanceof Error ? error.message : "the account's endpoint could not be resolved"
}
