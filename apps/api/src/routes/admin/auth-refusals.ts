import { AdminAuthError } from "@multi-ai-router/core"
import type { Context } from "hono"
import { adminAuthUnavailableResponse } from "../../errors/admin-auth-unavailable"
import { REQUEST_WALL, refusalBody } from "../../errors/render"
import type { RouterVerdict } from "../../errors/router-object"
import { describeRedacted } from "../../logging/redact"
import type { AdminAuthEnv } from "../../middleware/adminAuth"
import { AdminAuthUnavailableError } from "../../services/admin-auth"

/** OIDC absent is not an error — the door simply does not exist on this router. */
export function oidcNotConfigured(c: Context<AdminAuthEnv>): Response {
  return refuse(c, 404, "Not found", "not_found")
}

/** A refusal: the sentence and code as before, `error.router` beside them. */
export function refuse(
  c: Context<AdminAuthEnv>,
  status: 400 | 401 | 404 | 429,
  message: string,
  code: string | null,
  verdict: RouterVerdict = REQUEST_WALL,
): Response {
  return c.json(
    refusalBody(null, status, message, code, verdict, c.get("requestId") ?? null),
    status,
  )
}

/** The per-IP sign-in lockout: a clock clears it, at the `Retry-After` the response carries. */
export function lockout(retryAfterSeconds: number): RouterVerdict {
  return { wall: "clock", scope: "request", retryAfterSeconds }
}

/**
 * A sign-in that failed for a reason that is not the caller's: the store or the IdP did not answer.
 * `AdminAuthError` is a verdict; everything else reaching these routes is an outage, and answering
 * it 401 sends an operator looking for a wrong password.
 */
export function isSignInOutage(error: unknown): boolean {
  return !(error instanceof AdminAuthError)
}

export function logSignInOutage(c: Context<AdminAuthEnv>, door: string, error: unknown): void {
  const known = error instanceof AdminAuthUnavailableError
  const cause = known ? (error.cause ?? error) : error
  c.get("log").error("admin sign-in could not be judged", {
    component: "admin-auth",
    door,
    errorClass: cause instanceof Error ? cause.name : "unknown",
    reason: (known ? error.reason : undefined) ?? describeRedacted(cause),
    remedy: "docs/idea/13-admin-oidc.md#troubleshooting",
  })
}

export function refuseUnavailable(c: Context<AdminAuthEnv>): Response {
  const { body, retryAfterSeconds } = adminAuthUnavailableResponse(c.get("requestId") ?? null)
  c.header("Retry-After", String(retryAfterSeconds))
  return c.json(body, 503)
}

/** The IdP's own `error` code for the log: the OAuth token charset, or nothing recognizable. */
export function idpErrorCode(value: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : "unrecognized"
}
