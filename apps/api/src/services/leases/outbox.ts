import type { VendEvent } from "./events"

/** What a stream sends: an event, or `null` for a keepalive ping. */
export type StreamFrame = VendEvent | null

export interface StreamOutbox {
  push(frame: StreamFrame): void
  /** Drops what waits: once the check under way returns, nothing more is asked or sent. */
  close(): void
}

export interface StreamOutboxDeps {
  /** Asked before every frame. Must not reject. */
  readonly mayFollow: () => Promise<boolean>
  /** Must not reject; a write to a client that left is the caller's to swallow. */
  readonly write: (frame: StreamFrame) => Promise<unknown>
  /** The key may not follow any longer. */
  readonly onRefused: () => void
}

/**
 * What one pool watcher is still owed, sent one frame at a time. A check can hang on Postgres and a
 * write on a client that stopped reading, for as long as either likes, so what waits is bounded by
 * itself: each account's latest event, and one ping.
 */
export function createStreamOutbox(deps: StreamOutboxDeps): StreamOutbox {
  const waiting = new Map<string, StreamFrame>()
  let sending = false
  let closed = false

  const drain = async (): Promise<void> => {
    if (sending) return
    sending = true
    while (waiting.size > 0) {
      const allowed = await deps.mayFollow()
      // Taken after the check: a newer event may have replaced it, or `close` dropped it.
      const [next] = waiting
      if (next === undefined) break
      if (!allowed) {
        deps.onRefused()
        break
      }
      waiting.delete(next[0])
      await deps.write(next[1])
    }
    sending = false
  }

  return {
    push: (frame) => {
      if (closed) return
      const key = frame === null ? "ping" : frame.data.accountId
      // Out and in again, so accounts are heard in the order they last changed.
      waiting.delete(key)
      waiting.set(key, frame)
      void drain()
    },
    close: () => {
      closed = true
      waiting.clear()
    },
  }
}
