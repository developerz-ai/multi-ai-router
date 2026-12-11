import type { Logger } from "../../logging/logger"
import type { SdkInvocation } from "../claude-sdk/invoke"
import type { SessionPlan } from "../claude-sdk/session"
import { CLAUDE_FAST_CLI_VERSION } from "./integrity"
import type { FastFallbackReason, FastInvokerDeps } from "./invoker-types"

/** What the fallback launches with when the caller wired no lineage: a cold, honest session. */
const FRESH_SESSION: SessionPlan = { kind: "fresh", reason: "no-session" }
/** Distinct re-issued CLI builds announced per process; the version is client-supplied. */
const REISSUED_BUILDS_LOGGED = 32

const unavailableMessages = {
  credential: "The Claude subscription credential is unavailable for direct inference",
  model: "The Claude subscription model could not be resolved for direct inference",
  profile: "The Claude request is incompatible with the calibrated direct transport",
} satisfies Record<FastFallbackReason, string>

export function fastUnavailable(reason: FastFallbackReason): Response {
  return Response.json(
    { type: "error", error: { type: "overloaded_error", message: unavailableMessages[reason] } },
    { status: 503 },
  )
}

/** The pre-inference hand-off to the Agent SDK, counted, warned once per Account and reason. */
export function createFastFallback(deps: Pick<FastInvokerDeps, "sdk" | "onFallback" | "logger">) {
  const warned = new Set<string>()
  return async (input: SdkInvocation, reason: FastFallbackReason): Promise<Response> => {
    const sdk = deps.sdk
    // A permanent fallback (an identity-less `.claude.json`, an unresolved alias) is otherwise
    // invisible: say so once per Account and reason, never per request.
    const key = `${input.accountId}\0${reason}`
    if (!warned.has(key)) {
      warned.add(key)
      deps.logger?.warn(
        sdk === undefined
          ? "Claude direct inference unavailable for this account"
          : "Claude fast mode falls back to the SDK for this account",
        { component: "claude-fast", accountId: input.accountId, reason },
      )
    }
    if (sdk === undefined) return fastUnavailable(reason)
    deps.onFallback?.(reason, input.accountId)
    // The lineage plan, asked for only now: a direct turn never needs one. Without it the SDK would
    // flatten and re-send the whole transcript every turn and burn the window ~10x faster.
    const session = (await input.resolveSession?.(input.signal)) ?? FRESH_SESSION
    return sdk({ ...input, session })
  }
}

/**
 * A native client on another CLI build is served under the pinned identity (`request.ts`). Said
 * once per build, so an auto-update ahead of the pin is visible without a line per request.
 */
export function createReissueNote(logger: Logger | undefined) {
  const reissued = new Set<string>()
  return (nativeVersion: string, accountId: string): void => {
    if (reissued.has(nativeVersion) || reissued.size >= REISSUED_BUILDS_LOGGED) return
    reissued.add(nativeVersion)
    logger?.info("Claude fast mode re-issues another CLI build under its calibrated profile", {
      component: "claude-fast",
      accountId,
      nativeVersion,
      calibratedVersion: CLAUDE_FAST_CLI_VERSION,
    })
  }
}
