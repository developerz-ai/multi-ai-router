import type { SessionTurn } from "../../providers"

/** No store wired, or nothing asked for yet: a fresh SDK session, which is correct, just cold. */
export const NO_SESSION: SessionTurn = {
  plan: { kind: "fresh", reason: "no-session" },
  prepare: () => Promise.resolve(NO_SESSION),
  remember: () => {},
  release: () => {},
}

export interface DeferredTurn extends SessionTurn {
  /**
   * Hydrates the binding, resolves the lineage plan, claims the conversation and takes the fleet
   * lease. The first call does the work and every later one shares it. Only the direct-HTTP
   * transport's SDK fallback calls this, so a direct turn never pays for any of it.
   */
  take(signal?: AbortSignal): Promise<SessionTurn>
}

/**
 * A lineage turn that exists only if the transport asks for it.
 *
 * `plan` reads `fresh` until `take()` resolves, then the taken turn's own, so the attempt's
 * `sessionCarried` and stale-session eviction read the plan that actually launched. `remember` and
 * `release` reach the taken turn and are no-ops before it: the attempt keeps owning the turn's whole
 * lifecycle, whichever way the transport ended.
 */
export function deferredTurn(deps: {
  /** Warms the binding cache: a hit, or one indexed read. Never rejects (`SessionStore.binding`). */
  readonly hydrate: () => Promise<unknown>
  /** `SessionStore.resolve`: synchronous, and it takes the local claim. */
  readonly resolve: () => SessionTurn
}): DeferredTurn {
  let resolved: SessionTurn | undefined
  let prepared: SessionTurn | undefined
  let taking: Promise<SessionTurn> | undefined
  let closed = false

  const turn: DeferredTurn = {
    get plan() {
      return (prepared ?? resolved ?? NO_SESSION).plan
    },
    prepare: () => Promise.resolve(turn),
    remember: (sdkSessionId, assistantUuid) => prepared?.remember(sdkSessionId, assistantUuid),
    release: (outcome) => {
      closed = true
      // Both: `prepare` may have swapped the resolved turn for a fresh one over the same claim.
      // Prepared first: only it can have remembered, and a failed turn withdraws that while the
      // claim is still held (`session/turn.ts`); the resolved turn's release frees the claim.
      prepared?.release(outcome)
      resolved?.release(outcome)
    },
    take(signal) {
      taking ??= (async () => {
        await deps.hydrate()
        // An aborted turn launches nothing: a claim taken now would only surface as a refusal.
        if (closed || signal?.aborted === true) return NO_SESSION
        resolved = deps.resolve()
        const result = await resolved.prepare(signal)
        prepared = result
        // The attempt ended while the fleet lease was pending: nothing else would hand it back.
        if (closed) result.release("failed")
        return result
      })()
      return taking
    },
  }
  return turn
}
