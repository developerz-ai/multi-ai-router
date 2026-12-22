import { AdminAuthError } from "@multi-ai-router/core"
import type { Env } from "../../config/env"
import type { AdminAuthConfig } from "./config"
import { answered, LOCAL_ADMIN_USERNAME } from "./login-outcomes"
import { type CachedLocalConfigured, sessionPrincipalAdmitted } from "./principal"
import type { AdminAuthService } from "./service-types"
import { type AdminSession, type SessionStore, sessionExpiryMs } from "./sessionStore"
import { parseSignedSessionId } from "./sessionToken"

const NOT_AUTHENTICATED = "Admin authentication required"

interface SessionCheckDeps {
  readonly store: SessionStore
  readonly localConfigured: CachedLocalConfigured
  readonly adminOidc: Env["adminOidc"]
  readonly config: AdminAuthConfig
  readonly signingKey: Parameters<typeof parseSignedSessionId>[1]
  readonly now: () => number
}

/** The guard's half of the plane: which live session a cookie names, asked on every admin request. */
export function createSessionCheck(deps: SessionCheckDeps): AdminAuthService["authenticate"] {
  const { store, config } = deps

  return async (cookieValue) => {
    if (cookieValue === undefined || cookieValue.length === 0) {
      throw new AdminAuthError(NOT_AUTHENTICATED)
    }

    const id = parseSignedSessionId(cookieValue, deps.signingKey)
    if (id === null) throw new AdminAuthError(NOT_AUTHENTICATED)

    const session = await answered(store.get(id))
    if (session === undefined) throw new AdminAuthError(NOT_AUTHENTICATED)
    const admitted = sessionPrincipalAdmitted(session.username, {
      localUsername: LOCAL_ADMIN_USERNAME,
      localConfigured:
        session.username === LOCAL_ADMIN_USERNAME && (await deps.localConfigured.get()),
      oidc: deps.adminOidc,
    })
    if (!admitted) {
      // The password was removed or the email left the allowlist: the session goes with it.
      await answered(store.delete(session.id))
      throw new AdminAuthError(NOT_AUTHENTICATED)
    }

    const nowMs = deps.now()
    if (sessionExpiryMs(session) <= nowMs) {
      // Expiry is an invalidation, not a filter: the record goes away with the answer.
      await answered(store.delete(session.id))
      throw new AdminAuthError("Admin session has expired")
    }

    // The slide. In-memory `lastSeenAtMs` is authoritative for this response on every request;
    // the store write is coalesced to once per `touchIntervalSeconds` since the last *persisted*
    // `lastSeenAtMs` — the Postgres-backed store sees one write per interval per session, not one
    // per request. The persisted row lags by design: a session never expires early because of
    // this (expiry is checked above, before the slide, against the last-persisted value), it only
    // ever reports a slightly stale `lastSeenAtMs` to anything reading the store directly.
    const slid: AdminSession = {
      ...session,
      lastSeenAtMs: nowMs,
      idleExpiryMs: nowMs + config.idleTtlSeconds * 1000,
    }
    if (nowMs - session.lastSeenAtMs >= config.touchIntervalSeconds * 1000) {
      if (!(await answered(store.touch(slid)))) throw new AdminAuthError(NOT_AUTHENTICATED)
    }
    return slid
  }
}
