import type { VendAccountState } from "@multi-ai-router/core"

/**
 * The pool event fan-out behind `GET /v1/pools/:pool/events`. In process: prod runs one replica by
 * design (plan 101), so a subscriber on this process hears every transition this process makes.
 * A slow or broken listener is the stream's problem, never the publisher's — `publish` swallows
 * nothing it does not have to and never awaits a client.
 */

export const VEND_EVENT_NAMES = {
  ready: "account.ready",
  cooling_down: "account.cooling_down",
  exhausted: "account.exhausted",
  needs_reauth: "account.needs_reauth",
} as const satisfies Partial<Record<VendAccountState, string>>

export type VendEventName = (typeof VEND_EVENT_NAMES)[keyof typeof VEND_EVENT_NAMES]

export interface VendEvent {
  readonly event: VendEventName
  readonly data: {
    readonly accountId: string
    readonly label: string
    /** The pool's name, as apps address it. */
    readonly pool: string
    readonly state: VendAccountState
    readonly resetAt?: string
    readonly at: string
  }
}

export type VendEventListener = (event: VendEvent) => void

export interface VendEventHub {
  /** Returns the unsubscribe. */
  subscribe(poolId: string, listener: VendEventListener): () => void
  publish(poolId: string, event: VendEvent): void
  /** Aborted by {@link close}. A stream has no end of its own, so each one ends on this. */
  readonly closed: AbortSignal
  /** Shutdown: ends every open stream, before the HTTP drain would wait for them. */
  close(): void
}

export function createVendEventHub(onListenerError: (error: unknown) => void): VendEventHub {
  const listeners = new Map<string, Set<VendEventListener>>()
  const closing = new AbortController()
  return {
    closed: closing.signal,
    close: () => closing.abort(),
    subscribe: (poolId, listener) => {
      const set = listeners.get(poolId) ?? new Set()
      set.add(listener)
      listeners.set(poolId, set)
      return () => {
        set.delete(listener)
        if (set.size === 0) listeners.delete(poolId)
      }
    },
    publish: (poolId, event) => {
      for (const listener of listeners.get(poolId) ?? []) {
        try {
          listener(event)
        } catch (error) {
          onListenerError(error)
        }
      }
    },
  }
}
