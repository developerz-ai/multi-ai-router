import {
  AdminAuthError,
  type Dialect,
  isRouterError,
  KeyRevokedError,
  ROUTER_KEY_PREFIX,
} from "@multi-ai-router/core"
import type { Context, ErrorHandler, NotFoundHandler } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { adminAuthUnavailableResponse } from "../errors/admin-auth-unavailable"
import {
  dialectForPath,
  type ErrorResponse,
  isModelListingPath,
  notFoundResponse,
  toErrorResponse,
} from "../errors/render"
import { retryAfterHeaderSeconds } from "../errors/router-object"
import type { LogFields, Logger } from "../logging/logger"
import { dropQueryParams } from "../logging/query-error"
import { captureException } from "../observability"
import { AdminAuthUnavailableError } from "../services/admin-auth"
import {
  RequestAdmissionUnavailableError,
  RouterShutdownError,
} from "../services/dataplane/active-requests"
import { credentialStyle } from "../services/dataplane/auth/presented"
import { ROUTER_ATTEMPTS_HEADER, reconnectHeaders } from "../services/dataplane/router-headers"
import type { AppEnv } from "../types"
import { deferFailureLine, failureContext } from "./logger"

/**
 * The one place a thrown value becomes an HTTP response.
 *
 * A `RouterError` renders at its own stable status and code (`packages/core` owns that table);
 * anything else is a `500` with a generic body, its real detail logged and never returned. No
 * error body carries credential material, a stack, or the identity of an account that failed.
 */
export function errorHandler(
  fallbackLog: Logger,
  /** The console's Accounts page (`errors/reconnect.ts`), from `PUBLIC_URL`; null when unset. */
  consoleUrl: string | null = null,
): ErrorHandler<AppEnv> {
  return (err, c) => {
    // First: the stack below and the capture both read the error, and a failed statement's message
    // quotes the values it was given.
    dropQueryParams(err)
    const requestId = c.get("requestId") ?? null
    const response =
      err instanceof AdminAuthUnavailableError
        ? adminAuthUnavailableResponse(requestId)
        : toErrorResponse(err, dialectOf(c), requestId, consoleUrl)
    const log = c.get("log") ?? fallbackLog
    // One transport line per request: the failure folds into the logger's completion line, and is
    // written here only when no request logger is tracking this request (10.15).
    const emit = (level: "info" | "warn" | "error", fields: LogFields): void => {
      if (!deferFailureLine(c.req.raw, { level, fields })) log[level]("request failed", fields)
    }

    const fields = {
      method: c.req.method,
      path: c.req.path,
      status: response.status,
      requestId: c.get("requestId"),
      // What the request carried, by allowlist: enough to tell an empty body from a compressed one
      // from the wrong content type, and never a header that holds a credential.
      ...failureContext(c.req.raw.headers),
    }
    if (isRouterError(err)) {
      const level = response.status >= 500 ? "error" : "warn"
      // `reason` is present only on the errors carrying an operator-only diagnostic —
      // `AdminAuthError` today, whose message is one deliberately uninformative sentence for every
      // rejection. The kind belongs on this line and nowhere else: this is the only place a
      // `requestId` is bound, and the response body is built from `message`/`code` alone, so
      // logging it here cannot widen what the browser learns.
      const reason = err instanceof AdminAuthError ? err.reason : undefined
      // `error` is the whole `cause` chain, innermost first, scrubbed and bounded by the logger's
      // `Error` rendering (`logging/redact.ts`). Without it a `translation_failed` line said which
      // class refused and nothing about which field — 213 such lines in one production week carried
      // zero diagnostic content. Every `RouterError` message is router-authored and already the
      // client-facing body (`errors/render.ts`), so the line learns nothing the caller was not told.
      emit(level, {
        ...fields,
        errorClass: err.name,
        errorCode: err.code,
        error: err,
        ...(reason === undefined ? {} : { reason }),
        ...refusedKeyFields(err),
      })
    } else if (isShutdownRefusal(err)) {
      // Expected while the process drains: the request was turned away on purpose, so it is
      // neither a defect nor worth a stack — `info`, and kept out of GlitchTip below.
      emit("info", { ...fields, errorClass: err.name })
    } else if (err instanceof AdminAuthUnavailableError) {
      // The cause is the whole diagnosis: the store's own complaint, behind one fixed sentence.
      emit("error", { ...fields, errorClass: err.name, error: err })
    } else {
      // The message and stack are for the operator only — they never reach the response body.
      emit("error", { ...fields, errorClass: err.name, stack: err.stack })
    }

    // A 5xx reaches GlitchTip; a 4xx (quota exhausted, scope violation, rate-limited) is an
    // operational state, not a defect, and stays in logs only. No-op when no SENTRY_DSN is set.
    if (response.status >= 500 && !isShutdownRefusal(err)) {
      captureException(err, {
        tags: {
          errorClass: err.name,
          status: response.status,
          method: c.req.method,
          path: c.req.path,
          ...(isRouterError(err) ? { errorCode: err.code } : {}),
        },
        extra: { requestId: c.get("requestId") },
      })
    }

    return send(c, response)
  }
}

/**
 * Which key was refused, as the console's key list names it. The prefix goes without its fixed
 * `mar_live_`: the redactor scrubs whatever starts like a key, and that rule stays absolute.
 */
function refusedKeyFields(error: Error): LogFields {
  if (!(error instanceof KeyRevokedError) || error.key === undefined) return {}
  const { prefix, id, name } = error.key
  return {
    keyPrefix: prefix.slice(ROUTER_KEY_PREFIX.length),
    ...(id === undefined ? {} : { keyId: id }),
    ...(name === undefined ? {} : { keyName: name }),
  }
}

function isShutdownRefusal(error: Error): boolean {
  return error instanceof RouterShutdownError || error instanceof RequestAdmissionUnavailableError
}

export function notFoundHandler(): NotFoundHandler<AppEnv> {
  return (c) => send(c, notFoundResponse(dialectOf(c), c.get("requestId") ?? null, c.req.path))
}

/** The caller's dialect: the path's own, or on the model listing the one its answers are chosen by. */
function dialectOf(c: Context<AppEnv>): Dialect | null {
  if (!isModelListingPath(c.req.path)) return dialectForPath(c.req.path)
  return credentialStyle(c.req.header("x-api-key")) === "anthropic" ? "anthropic" : null
}

function send(c: Context<AppEnv>, response: ErrorResponse): Response {
  // Every rendered error counts its upstream attempts — `0` for one refused before the dispatcher.
  c.header(ROUTER_ATTEMPTS_HEADER, String(response.body.error.router?.attempts ?? 0))
  for (const [name, value] of Object.entries(
    reconnectHeaders(response.body.error.router?.reconnect),
  ))
    c.header(name, value)
  if (response.retryAfterSeconds !== null)
    c.header("Retry-After", String(retryAfterHeaderSeconds(response.retryAfterSeconds)))
  return c.json(response.body, response.status as ContentfulStatusCode)
}
