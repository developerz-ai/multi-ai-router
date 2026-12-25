import type { KeyScope } from "@multi-ai-router/core"
import type { Logger } from "../../logging/logger"
import {
  type AdminResult,
  AUDIT_KINDS,
  AUDIT_SUBJECTS,
  type AuditRecorder,
  notFound,
  ok,
} from "../admin"
import { UNKNOWN_CLIENT_IP } from "../admin-auth"
import { ipThrottleKey, ipv6Prefix64 } from "../admin-auth/throttle"
import type { ApiKeyView, KeysService } from "../keys"
import { generateDeviceCode, generateUserCode, readUserCode } from "./codes"
import { suggestKeyName } from "./key-name"
import { createPendingGrants, type PollOutcome, type StartOutcome } from "./pending"
import type { ApproveConnectBody } from "./schemas"

/**
 * A client gets a router key by the operator's console login instead of a pasted key: OAuth 2.0's
 * device grant (RFC 8628), whose access token is an ordinary router key.
 *
 * **Between approve and poll only the key's id is held, never its value.** The value stays where
 * every key's value is, encrypted in Postgres, and the poll that finds the approval decrypts it. So
 * a heap dump holds no key, a restart loses none, and a key revoked in between is not handed out.
 */
export interface DeviceGrantService {
  start(request: ConnectingClient): StartedGrant | Extract<StartOutcome, { kind: "full" }>
  poll(deviceCode: string, clientId: string): Promise<TokenOutcome>
  find(userCode: string, username: string): Promise<AdminResult<ConnectRequestView>>
  /** Mints through `KeysService.create`. A refused mint leaves the request waiting. */
  approve(userCode: string, body: ApproveConnectBody): Promise<AdminResult<ApiKeyView>>
  deny(userCode: string): Promise<AdminResult<{ readonly denied: true }>>
}

export interface ConnectingClient {
  readonly clientId: string
  readonly clientName: string | null
  readonly deviceName: string | null
  readonly profile: string | null
  /** As `middleware/clientIp.ts` resolved it. */
  readonly address: string
}

export interface StartedGrant {
  readonly kind: "started"
  readonly deviceCode: string
  readonly userCode: string
  readonly expiresInSeconds: number
  readonly pollIntervalSeconds: number
}

export type TokenOutcome =
  | {
      readonly kind: "granted"
      readonly key: string
      readonly name: string
      readonly scope: KeyScope
      /** `null`: the key never expires. */
      readonly expiresInSeconds: number | null
    }
  /** The approved key could not be read just now. Nothing is lost: the next poll may have it. */
  | { readonly kind: "temporarily_unavailable"; readonly retryAfterSeconds: number }
  | { readonly kind: Exclude<PollOutcome["kind"], "ready"> }

/** What the approval page shows. The client's own words, and the address the router saw. */
export interface ConnectRequestView {
  readonly userCode: string
  readonly clientId: string
  readonly clientName: string | null
  readonly deviceName: string | null
  readonly profile: string | null
  readonly address: string | null
  readonly requestedAt: string
  readonly expiresAt: string
  readonly suggestedName: string
  /** What an approval that names no `lifetimeDays` gives the key (`CONNECT_KEY_TTL_DAYS`). */
  readonly defaultLifetimeDays: number
}

export interface DeviceGrantServiceDeps {
  readonly keys: Pick<KeysService, "list" | "create" | "deliver">
  readonly audit: AuditRecorder
  readonly logger: Pick<Logger, "error">
  readonly now: () => Date
  /** `Env.connectRequests`. */
  readonly limits: {
    readonly ttlSeconds: number
    readonly pollIntervalSeconds: number
    readonly maxPending: number
    readonly maxPendingPerAddress: number
    readonly keyLifetimeDays: number
  }
}

const DAY_MS = 86_400_000

/** One answer for unknown, decided and expired: an operator's typo learns nothing from it. */
const UNKNOWN_REQUEST = notFound(
  "no client is waiting under this code: it may have expired, or it was already decided",
  "connect_request_not_found",
)

export function createDeviceGrantService(deps: DeviceGrantServiceDeps): DeviceGrantService {
  const { keys, limits } = deps
  const now = () => deps.now().getTime()
  const grants = createPendingGrants({
    ttlMs: limits.ttlSeconds * 1_000,
    pollIntervalMs: limits.pollIntervalSeconds * 1_000,
    maxPending: limits.maxPending,
    maxPendingPerAddress: limits.maxPendingPerAddress,
    codes: { device: generateDeviceCode, user: generateUserCode },
  })

  return {
    start: ({ address: seen, ...client }) => {
      const address = unmapped(seen)
      const outcome = grants.start(
        {
          ...client,
          address: address === UNKNOWN_CLIENT_IP ? null : address,
          addressKey: addressKeyOf(address),
        },
        now(),
      )
      if (outcome.kind === "full") return outcome
      return {
        kind: "started",
        deviceCode: outcome.deviceCode,
        userCode: outcome.userCode,
        expiresInSeconds: limits.ttlSeconds,
        pollIntervalSeconds: limits.pollIntervalSeconds,
      }
    },

    poll: async (deviceCode, clientId) => {
      const outcome = grants.poll(deviceCode, clientId, now())
      if (outcome.kind !== "ready") return outcome
      try {
        const delivered = await keys.deliver(outcome.keyId)
        outcome.settle()
        // Revoked or deleted since the approval: the operator took the answer back.
        if (!delivered.ok) return { kind: "access_denied" }
        const { value, name, scope, expiresAt } = delivered.value
        const expiresInSeconds =
          expiresAt === null ? null : Math.floor((expiresAt.getTime() - now()) / 1_000)
        return { kind: "granted", key: value, name, scope, expiresInSeconds }
      } catch (error) {
        outcome.release()
        deps.logger.error("an approved key could not be handed to its client", {
          component: "device-grant",
          keyId: outcome.keyId,
          error,
        })
        return {
          kind: "temporarily_unavailable",
          retryAfterSeconds: limits.pollIntervalSeconds,
        }
      }
    },

    find: async (userCode, username) => {
      const grant = grants.find(readUserCode(userCode) ?? "", now())
      if (grant === undefined) return UNKNOWN_REQUEST
      const listed = await keys.list()
      if (!listed.ok) return listed
      const { clientId, clientName, deviceName, profile, address } = grant
      return ok({
        userCode: grant.userCode,
        clientId,
        clientName,
        deviceName,
        profile,
        address,
        requestedAt: new Date(grant.requestedAt).toISOString(),
        expiresAt: new Date(grant.expiresAt).toISOString(),
        suggestedName: suggestKeyName({
          username,
          clientId,
          deviceName,
          profile,
          taken: new Set(listed.value.map((key) => key.name)),
        }),
        defaultLifetimeDays: limits.keyLifetimeDays,
      })
    },

    approve: async (userCode, { lifetimeDays = limits.keyLifetimeDays, ...body }) => {
      const at = now()
      const claim = grants.claim(readUserCode(userCode) ?? "", at)
      if (claim === undefined) return UNKNOWN_REQUEST
      const { clientId, clientName, deviceName, profile, address } = claim.request
      const expiry =
        lifetimeDays === null ? {} : { expiresAt: new Date(at + lifetimeDays * DAY_MS) }
      const minted = await keys
        .create(
          { ...body, ...expiry, tool: clientId },
          { clientName, profile, deviceName, address },
        )
        .catch((error: unknown) => {
          claim.release()
          throw error
        })
      if (!minted.ok) {
        claim.release()
        return minted
      }
      claim.approve(minted.value.id)
      const { value: _forTheClientAlone, ...view } = minted.value
      return ok(view)
    },

    deny: async (userCode) => {
      const claim = grants.claim(readUserCode(userCode) ?? "", now())
      if (claim === undefined) return UNKNOWN_REQUEST
      const { clientId, clientName, deviceName, profile, address } = claim.request
      // Written down first: a denial with no row would be one nobody can account for.
      try {
        await deps.audit.record({
          kind: AUDIT_KINDS.connectDenied,
          subjectType: AUDIT_SUBJECTS.connectRequest,
          subjectId: claim.request.userCode,
          detail: { tool: clientId, requestedBy: { clientName, profile, deviceName, address } },
        })
      } catch (error) {
        claim.release()
        throw error
      }
      claim.deny()
      return ok({ denied: true })
    },
  }
}

/** An IPv4 client as a dual-stack socket names it (`::ffff:192.0.2.1`) is shown as its IPv4. */
function unmapped(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/iu, "")
}

/**
 * The address as the per-address cap counts it. One home or office line is handed up to a /48, and
 * at a /64 each, as the login throttle counts, a single subscriber could hold every place.
 */
function addressKeyOf(address: string): string {
  const prefix = ipv6Prefix64(address)
  return prefix === null ? ipThrottleKey(address) : `ip6:${prefix.split(":", 3).join(":")}`
}
