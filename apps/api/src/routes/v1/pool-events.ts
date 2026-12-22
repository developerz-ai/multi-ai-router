import { describeError, isRouterError } from "@multi-ai-router/core"
import type { PoolRow } from "@multi-ai-router/db"
import type { SSEStreamingApi } from "hono/streaming"
import type { Logger } from "../../logging/logger"
import type { LeaseRoutesDeps } from "./leases"

/**
 * One open `GET /v1/pools/:pool/events`. It has no end of its own, so it ends when the client
 * leaves, when the router shuts down (an idle watcher would otherwise hold the whole HTTP drain),
 * or when its key may no longer follow the pool — asked before every frame, so a revoked or
 * re-scoped key hears nothing more, and neither does one the router cannot vouch for.
 */
export interface PoolWatcher {
  readonly pool: PoolRow
  /** The router key as the client sent it. */
  readonly presented: string
  /** Aborted when the client leaves. */
  readonly signal: AbortSignal
  readonly log: Pick<Logger, "warn">
}

type Deps = Pick<LeaseRoutesDeps, "verifier" | "leases" | "events" | "keepaliveSeconds">

const PING = ": ping\n\n"

export async function followPool(
  deps: Deps,
  stream: SSEStreamingApi,
  watcher: PoolWatcher,
): Promise<void> {
  const { promise: ended, resolve: end } = Promise.withResolvers<void>()
  // One after another: a key check that takes longer must not reorder the frames.
  let sending = Promise.resolve()
  const send = (write: () => Promise<unknown>): void => {
    sending = sending.then(async () => {
      if (!(await mayFollow(deps, watcher))) return end()
      // A write after the client left rejects; the stream is ending anyway.
      void write().catch(() => undefined)
    })
  }

  const unsubscribe = deps.events.subscribe(watcher.pool.id, (event) =>
    send(() => stream.writeSSE({ event: event.event, data: JSON.stringify(event.data) })),
  )
  const ping = setInterval(() => send(() => stream.write(PING)), deps.keepaliveSeconds * 1_000)
  const endings = [watcher.signal, deps.events.closed]
  const onEnd = (): void => end()
  for (const ending of endings) ending.addEventListener("abort", onEnd, { once: true })
  stream.onAbort(onEnd)
  try {
    await stream.write(PING)
    if (!endings.some((ending) => ending.aborted)) await ended
  } finally {
    clearInterval(ping)
    unsubscribe()
    for (const ending of endings) ending.removeEventListener("abort", onEnd)
  }
}

/**
 * Never rejects. Any refusal is `false`, the verifier's `503` too: it serves a verified copy through
 * an outage, so having none means the key was revoked or edited here, or went too long unchecked.
 * Past that, a pool that could not be read says nothing about the key.
 */
async function mayFollow(
  deps: Pick<Deps, "verifier" | "leases">,
  { pool, presented, log }: PoolWatcher,
): Promise<boolean> {
  try {
    await deps.leases.subscribable(await deps.verifier.verify(presented), pool.id)
    return true
  } catch (error) {
    if (isRouterError(error)) return false
    log.warn("pool event stream could not re-check its pool", {
      pool: pool.name,
      error: describeError(error, Number.POSITIVE_INFINITY),
    })
    return true
  }
}
