import type { ShutdownPhase } from "./run-phases"

export interface ShutdownSteps {
  /** Waits out `SHUTDOWN_READY_GRACE_MS` while `/readyz` already answers `503`. */
  readonly announceUnready: () => Promise<void>
  /** Ends the streams that have no end of their own, which the drain would otherwise wait for. */
  readonly endEventStreams: () => void
  /** Closes the listener and waits, bounded, for responses in flight. */
  readonly drainHttp: () => Promise<void>
  /** Lets the hand-over of the config-dir accounts, begun inside the drain, finish within a bound. */
  readonly finishHandOver: () => Promise<void>
  /** Turns new data-plane requests away with a typed `503`. */
  readonly closeAdmission: () => void
  readonly stopRuntime: () => Promise<void>
  readonly closeDatabase: () => Promise<void>
}

/**
 * The shutdown order, as data so it is testable.
 *
 * Readiness fails first and admission stays open through the grace: the window exists so a
 * request that still arrives while the balancer notices is *served*. Closing admission before it
 * turned the whole grace into guaranteed `503`s.
 *
 * Admission closes only after the HTTP drain. The closed listener is what keeps new requests out;
 * a request it had already accepted, still uploading its body or being verified, is in flight like
 * any other, and refusing it was one more `503` per release.
 *
 * The runtime stops only after the hand-over: its first step ends every CLI still running. Traffic
 * can be over long before a background turn is, and that turn may be the one renewing a login.
 */
export function shutdownPhases(steps: ShutdownSteps): readonly ShutdownPhase[] {
  return [
    { name: "readiness-grace", run: steps.announceUnready },
    { name: "event-streams", run: steps.endEventStreams },
    { name: "http-drain", run: steps.drainHttp },
    { name: "hand-over", run: steps.finishHandOver },
    { name: "admission", run: steps.closeAdmission },
    { name: "runtime", run: steps.stopRuntime },
    { name: "database", run: steps.closeDatabase },
  ]
}
