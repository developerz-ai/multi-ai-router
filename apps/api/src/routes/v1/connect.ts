import { type Context, Hono } from "hono"
import { signInAuditContext } from "../../middleware/auditContext"
import { requestClientIp } from "../../middleware/clientIp"
import { validate } from "../../services/admin"
import { type AdminAuthService, firstForwardedProto } from "../../services/admin-auth"
import {
  DEVICE_CODE_GRANT,
  type DeviceGrantService,
  deviceAuthorizationBody,
  deviceTokenBody,
  type TokenOutcome,
} from "../../services/device-grant"
import { readOAuthParams } from "../../services/device-grant/params"
import type { AppEnv } from "../../types"

/**
 * How a client that holds only this router's URL gets a key (RFC 8628, found by RFC 8414):
 *
 * | Path | |
 * |---|---|
 * | `GET /.well-known/oauth-authorization-server` | where the other two are |
 * | `POST /v1/connect/device` | ask: a code for the client, a code for the person |
 * | `POST /v1/connect/token` | poll: the key, once an operator approved (`routes/admin/connect.ts`) |
 *
 * **Unauthenticated, all three**: a caller with a credential would not need them. What an anonymous
 * caller can cause is bounded in `services/device-grant/pending.ts`. They exist where a person can
 * sign in to approve, and are a `404` where nobody can, as on a router that predates them: a client
 * reads both as "ask for a key".
 *
 * Errors are OAuth's flat `{error, error_description}`, not a dialect's envelope: no model client
 * calls these paths, and every OAuth library reads that shape.
 */

const DISCOVERY_PATH = "/.well-known/oauth-authorization-server"
const DEVICE_PATH = "/v1/connect/device"
const TOKEN_PATH = "/v1/connect/token"

/** The console page an operator approves on (`apps/web`). */
const APPROVAL_PATH = "/connect"

const DOCUMENTATION_URL = "https://github.com/developerz-ai/multi-ai-router"

export interface ConnectRoutesDeps {
  readonly service: Pick<DeviceGrantService, "start" | "poll">
  readonly auth: Pick<AdminAuthService, "oidcConfigured" | "methods">
  /** `Env.publicUrl`. Null: the address the client itself reached the router by. */
  readonly publicUrl: string | null
  /** `trustedProxyHops(TRUST_PROXY, TRUST_PROXY_HOPS)`, for the address the approval page shows. */
  readonly trustedHops: number
  /** The ceiling every anonymous admin body has (`ADMIN_LOGIN_JSON_MAX_BYTES`). */
  readonly maximumBytes: number
}

export function connectRoutes(deps: ConnectRoutesDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  for (const path of [DISCOVERY_PATH, DEVICE_PATH, TOKEN_PATH]) {
    // By path, never `*`: these mount at the root, in front of every inference route.
    routes.use(path, signInAuditContext(deps.trustedHops), async (c, next) => {
      const canSignIn = deps.auth.oidcConfigured || (await deps.auth.methods()).local
      if (!canSignIn) return c.notFound()
      c.header("Cache-Control", "no-store")
      return next()
    })
  }

  routes.get(DISCOVERY_PATH, (c) => {
    const issuer = originOf(c, deps.publicUrl)
    return c.json({
      issuer,
      device_authorization_endpoint: `${issuer}${DEVICE_PATH}`,
      token_endpoint: `${issuer}${TOKEN_PATH}`,
      grant_types_supported: [DEVICE_CODE_GRANT],
      token_endpoint_auth_methods_supported: ["none"],
      response_types_supported: [],
      service_documentation: DOCUMENTATION_URL,
    })
  })

  routes.post(DEVICE_PATH, async (c) => {
    const body = validate(deviceAuthorizationBody, await readOAuthParams(c.req.raw, deps))
    if (!body.ok) return refuse(c, "invalid_request", body.failure.message)

    const started = deps.service.start({
      clientId: body.value.client_id,
      clientName: body.value.client_name,
      deviceName: body.value.device_name,
      profile: body.value.profile,
      address: requestClientIp(c, deps.trustedHops),
    })
    if (started.kind === "full") {
      c.header("Retry-After", String(started.retryAfterSeconds))
      return refuse(c, "slow_down", "too many logins are waiting for an approval", 429)
    }
    const approval = `${originOf(c, deps.publicUrl)}${APPROVAL_PATH}`
    return c.json({
      device_code: started.deviceCode,
      user_code: started.userCode,
      verification_uri: approval,
      verification_uri_complete: `${approval}?code=${started.userCode}`,
      expires_in: started.expiresInSeconds,
      interval: started.pollIntervalSeconds,
    })
  })

  routes.post(TOKEN_PATH, async (c) => {
    const body = validate(deviceTokenBody, await readOAuthParams(c.req.raw, deps))
    if (!body.ok) return refuse(c, "invalid_request", body.failure.message)
    if (body.value.grant_type !== DEVICE_CODE_GRANT)
      return refuse(c, "unsupported_grant_type", `grant_type must be ${DEVICE_CODE_GRANT}`)

    const outcome = await deps.service.poll(body.value.device_code, body.value.client_id)
    if (outcome.kind === "granted")
      return c.json({
        access_token: outcome.key,
        token_type: "Bearer",
        // RFC 6749 §5.1: seconds from now. Left out for a key that never expires.
        ...(outcome.expiresInSeconds === null ? {} : { expires_in: outcome.expiresInSeconds }),
        scope: outcome.scope,
        key_name: outcome.name,
      })
    if (outcome.kind === "temporarily_unavailable") {
      c.header("Retry-After", String(outcome.retryAfterSeconds))
      return refuse(c, outcome.kind, DESCRIPTIONS[outcome.kind], 503)
    }
    return refuse(c, outcome.kind, DESCRIPTIONS[outcome.kind])
  })

  return routes
}

const DESCRIPTIONS: Readonly<Record<Exclude<TokenOutcome["kind"], "granted">, string>> = {
  authorization_pending: "nobody has approved or denied this login yet",
  slow_down: "polling too fast: add 5 seconds to the interval",
  access_denied: "the login was denied",
  expired_token: "the login was not approved in time: start again",
  invalid_grant: "the device code is unknown, already used, or was issued to another client",
  temporarily_unavailable: "the login is approved but its key could not be read: keep polling",
}

function refuse(
  c: Context<AppEnv>,
  error: string,
  description: string,
  status: 400 | 429 | 503 = 400,
): Response {
  return c.json({ error, error_description: description }, status)
}

/**
 * The origin the client is told to use. `X-Forwarded-Proto` counts whether or not `TRUST_PROXY` is
 * set, as for the session cookie (`services/admin-auth/cookies.ts`): a forged one only misleads the
 * caller that forged it, and without it every router behind a TLS proxy would send its clients to
 * `http://`.
 */
function originOf(c: Context<AppEnv>, publicUrl: string | null): string {
  if (publicUrl !== null) return new URL(publicUrl).origin
  const url = new URL(c.req.url)
  if (firstForwardedProto(c.req.header("x-forwarded-proto")) === "https") url.protocol = "https:"
  return url.origin
}
