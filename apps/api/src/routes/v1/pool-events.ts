import { describeError, isRouterError } from "@multi-ai-router/core"
import type { PoolRow } from "@multi-ai-router/db"
import type { SSEStreamingApi } from "hono/streaming"
import type { Logger } from "../../logging/logger"
import { createStreamOutbox, holdsPool } from "../../services/leases"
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

type Deps = Pick<LeaseRoutesDeps, "verifier" | "events" | "keepaliveSeconds">

const PING = ": ping\n\n"

export async function followPool(
  deps: Deps,
  stream: SSEStreamingApi,
  watcher: PoolWatcher,
): Promise<void> {
  const { promise: ended, resolve: end } = Promise.withResolvers<void>()
  const outbox = createStreamOutbox({
    mayFollow: () => mayFollow(deps, watcher),
    // Neither write rejects: Hono swallows one made after the client left.
    write: (frame) =>
      frame === null
        ? stream.write(PING)
        : stream.writeSSE({ event: frame.event, data: JSON.stringify(frame.data) }),
    onRefused: end,
  })

  const unsubscribe = deps.events.subscribe(watcher.pool.id, outbox.push)
  const ping = setInterval(() => outbox.push(null), deps.keepaliveSeconds * 1_000)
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
    outbox.close()
    for (const ending of endings) ending.removeEventListener("abort", onEnd)
  }
}

/**
 * Never rejects. The key alone is asked for, and last: a read of the pool after it could hang while
 * the key is revoked, and a pool that is gone is gone from the key's scope too. Any refusal is
 * `false`, the verifier's `503` too: it serves a verified copy through an outage, so having none
 * means the key was revoked or edited here, or went too long unchecked.
 */
async function mayFollow(
  { verifier }: Pick<Deps, "verifier">,
  { pool, presented, log }: PoolWatcher,
): Promise<boolean> {
  try {
    return holdsPool(await verifier.verify(presented), pool.id)
  } catch (error) {
    if (!isRouterError(error))
      log.warn("pool event stream could not check its key; ending it", {
        pool: pool.name,
        error: describeError(error, Number.POSITIVE_INFINITY),
      })
    return false
  }
}
