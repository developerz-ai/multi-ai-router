import { deviceCodeHandle, deviceCodeMatches, type HeldDeviceCode, holdDeviceCode } from "./codes"

/**
 * Device grants waiting for an operator: the state machine behind `/v1/connect/*` and
 * `/api/admin/connect/*`. Pure over the instants and the codes it is given; no timer, no I/O.
 *
 *   pending ──claim──▶ approving ──approve──▶ approved ──poll──▶ delivering ──settle──▶ gone
 *                          ├──release──▶ pending   ▲                 └──release──┐
 *                          └──deny──▶ denied       └─────────────────────────────┘
 *
 * `approving` (which a denial passes through too, while it is audited) and `delivering` are the two moments the caller is awaiting Postgres. Each is entered
 * before that wait, so two operators cannot mint two keys and two polls cannot both be handed one.
 *
 * **In process memory, not Postgres.** The router is one replica, a request lives ten minutes, and
 * a restart costs the person one more `lol init` (the client hears `invalid_grant`). A table would
 * be a write any anonymous caller can cause.
 */

export interface PendingGrantsOptions {
  readonly ttlMs: number
  /** The least time between two polls of one request; sooner is `slow_down`. */
  readonly pollIntervalMs: number
  readonly maxPending: number
  readonly maxPendingPerAddress: number
  readonly codes: { readonly device: () => string; readonly user: () => string }
}

/** What the client said about itself, and where it said it from. Never verified. */
export interface GrantRequest {
  readonly clientId: string
  readonly clientName: string | null
  readonly deviceName: string | null
  readonly profile: string | null
  readonly address: string | null
  /** The address as the per-address cap counts it (`ipThrottleKey`). */
  readonly addressKey: string
}

export interface WaitingGrant extends GrantRequest {
  readonly userCode: string
  readonly requestedAt: number
  readonly expiresAt: number
}

export type StartOutcome =
  | {
      readonly kind: "started"
      readonly deviceCode: string
      readonly userCode: string
      readonly expiresAt: number
    }
  | { readonly kind: "full"; readonly retryAfterSeconds: number }

export type PollOutcome =
  | {
      readonly kind:
        | "authorization_pending"
        | "slow_down"
        | "access_denied"
        | "expired_token"
        | "invalid_grant"
    }
  | {
      readonly kind: "ready"
      readonly keyId: string
      /** The request is answered: its codes are worth nothing from here. */
      readonly settle: () => void
      /** The key could not be read: the next poll may try again. */
      readonly release: () => void
    }

/** One operator's hold on a request while the decision is written down. */
export interface DecisionClaim {
  readonly request: WaitingGrant
  readonly approve: (keyId: string) => void
  readonly deny: () => void
  /** Nothing was decided: the request waits for another try. */
  readonly release: () => void
}

export interface PendingGrants {
  start(request: GrantRequest, at: number): StartOutcome
  /** The request a user code names, while it still waits for a decision. */
  find(userCode: string, at: number): WaitingGrant | undefined
  claim(userCode: string, at: number): DecisionClaim | undefined
  poll(deviceCode: string, clientId: string, at: number): PollOutcome
  /** Requests held in memory, expired ones not yet swept included. */
  size(): number
}

type GrantState =
  | { readonly kind: "pending" | "approving" | "denied" }
  | { readonly kind: "approved" | "delivering"; readonly keyId: string }

interface Grant extends WaitingGrant {
  readonly deviceCode: HeldDeviceCode
  state: GrantState
  polledAt: number | null
}

export function createPendingGrants(options: PendingGrantsOptions): PendingGrants {
  const { ttlMs, pollIntervalMs, codes } = options
  // Oldest first in both, and every request lives equally long, so oldest is also next to expire.
  const byUserCode = new Map<string, Grant>()
  const byHandle = new Map<string, Grant>()

  const drop = (grant: Grant): void => {
    byUserCode.delete(grant.userCode)
    byHandle.delete(grant.deviceCode.handle)
  }

  /**
   * An expired request is kept for one more lifetime, so its client hears `expired_token` and not
   * that its code never existed. Only live ones count against the caps, and at most `maxPending` can
   * start per lifetime, so at most twice that many are ever held.
   */
  const sweep = (at: number): void => {
    for (const grant of byUserCode.values()) {
      if (at < grant.expiresAt + ttlMs) return
      drop(grant)
    }
  }

  const waiting = (userCode: string, at: number): Grant | undefined => {
    const grant = byUserCode.get(userCode)
    return grant?.state.kind === "pending" && at < grant.expiresAt ? grant : undefined
  }

  const freshUserCode = (): string => {
    for (;;) {
      const code = codes.user()
      if (!byUserCode.has(code)) return code
    }
  }

  return {
    start: (request, at) => {
      sweep(at)
      // Counted in place: an anonymous caller at the cap runs this loop as often as it likes.
      let live = 0
      let sameAddress = 0
      let first: Grant | undefined
      let firstSameAddress: Grant | undefined
      for (const grant of byUserCode.values()) {
        // A denied request holds nothing to hand over, so it gives its slot back at once.
        if (at >= grant.expiresAt || grant.state.kind === "denied") continue
        live += 1
        first ??= grant
        if (grant.addressKey !== request.addressKey) continue
        sameAddress += 1
        firstSameAddress ??= grant
      }
      const next =
        sameAddress >= options.maxPendingPerAddress
          ? firstSameAddress
          : live >= options.maxPending
            ? first
            : undefined
      if (next !== undefined)
        return { kind: "full", retryAfterSeconds: Math.ceil((next.expiresAt - at) / 1_000) }

      const deviceCode = codes.device()
      const grant: Grant = {
        ...request,
        userCode: freshUserCode(),
        deviceCode: holdDeviceCode(deviceCode),
        requestedAt: at,
        expiresAt: at + ttlMs,
        state: { kind: "pending" },
        polledAt: null,
      }
      byUserCode.set(grant.userCode, grant)
      byHandle.set(grant.deviceCode.handle, grant)
      return { kind: "started", deviceCode, userCode: grant.userCode, expiresAt: grant.expiresAt }
    },

    find: waiting,

    claim: (userCode, at) => {
      const grant = waiting(userCode, at)
      if (grant === undefined) return undefined
      grant.state = { kind: "approving" }
      return {
        request: grant,
        approve: (keyId) => {
          grant.state = { kind: "approved", keyId }
        },
        deny: () => {
          grant.state = { kind: "denied" }
        },
        release: () => {
          grant.state = { kind: "pending" }
        },
      }
    },

    poll: (deviceCode, clientId, at) => {
      const grant = byHandle.get(deviceCodeHandle(deviceCode))
      if (
        grant === undefined ||
        !deviceCodeMatches(grant.deviceCode, deviceCode) ||
        grant.clientId !== clientId
      )
        return { kind: "invalid_grant" }
      const { state } = grant
      // An approval is fetched for one more lifetime. The client's clock starts after ours, so the
      // last poll of one approved in the final seconds lands past the end; refused there, it would
      // leave a live key nobody holds and a page that said "Done".
      const minted = state.kind === "approved" || state.kind === "delivering"
      if (at >= grant.expiresAt + (minted ? ttlMs : 0)) return { kind: "expired_token" }

      if (state.kind === "denied") return { kind: "access_denied" }
      if (state.kind === "approved") {
        const { keyId } = state
        grant.state = { kind: "delivering", keyId }
        return {
          kind: "ready",
          keyId,
          settle: () => drop(grant),
          release: () => {
            grant.state = { kind: "approved", keyId }
          },
        }
      }
      const early = grant.polledAt !== null && at - grant.polledAt < pollIntervalMs
      grant.polledAt = at
      return { kind: early ? "slow_down" : "authorization_pending" }
    },

    size: () => byUserCode.size,
  }
}
