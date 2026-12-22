import {
  DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS,
  type Dialect,
  isRouterError,
  NoHealthyAccountError,
  RetryableRouterError,
} from "@multi-ai-router/core"
import { redactValue } from "../logging/redact"
import {
  RequestAdmissionUnavailableError,
  RouterShutdownError,
} from "../services/dataplane/active-requests"
import { ClientCancelledError } from "../services/dataplane/relay-cancellation"
import { reconnectOf, reconnectSentence } from "./reconnect"
import {
  type RouterErrorObject,
  type RouterVerdict,
  requestFactsOf,
  routerErrorObject,
  verdictObject,
} from "./router-object"

/**
 * Turns a thrown value into the HTTP status and the dialect-appropriate JSON body the client
 * gets. Pure — no Hono, no logging, no I/O — so the mapping is unit-testable on its own.
 * (`redactValue` is a pure string scrub that happens to live under `logging/`; it emits nothing.)
 *
 * The status and code come from the `RouterError` instance itself (`packages/core` owns that
 * table); this module only decides how the failure is *rendered*. Anything that is not a
 * `RouterError` is a generic `500`: the real detail is logged, never returned.
 * Shapes: docs/idea/06-protocol-translation.md#error-shapes.
 *
 * Every message leaves through `renderErrorBody`, and it scrubs — one choke point rather than a
 * rule each of its eight callers has to remember. Router-authored messages interpolate upstream
 * text (`services/dataplane/chain.ts` folds a failure's message into "every attempt failed: …"),
 * and an upstream is free to quote a credential back at us inside one.
 */

/** An error body is one of two shapes; every OpenAI dialect shares the second. */
export interface AnthropicErrorBody {
  readonly type: "error"
  readonly error: {
    readonly type: string
    readonly message: string
    readonly router?: RouterErrorObject
  }
}

export interface OpenAiErrorBody {
  readonly error: {
    readonly message: string
    readonly type: string
    readonly param: null
    readonly code: string | null
    readonly router?: RouterErrorObject
  }
}

export type ErrorBody = AnthropicErrorBody | OpenAiErrorBody

export interface ErrorResponse {
  readonly status: number
  readonly body: ErrorBody
  /** Rendered as the `Retry-After` header when present. */
  readonly retryAfterSeconds: number | null
}

const INTERNAL_ERROR_MESSAGE = "Internal server error"

const ANTHROPIC_ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  503: "overloaded_error",
}

const OPENAI_ERROR_TYPES: Record<number, string> = {
  401: "authentication_error",
  403: "permission_error",
  429: "rate_limit_error",
}

/**
 * The ingress dialect a path speaks, or null for everything else (admin plane, health, unknown
 * routes) — those render in the OpenAI shape, which is the more widely understood of the two.
 */
export function dialectForPath(path: string): Dialect | null {
  if (path === "/v1/messages" || path === "/v1/messages/count_tokens") return "anthropic"
  // `/v1/embeddings` is dialect-neutral on the wire; it maps here for the error shape, which is the
  // OpenAI one every client that calls it expects.
  if (path === "/v1/chat/completions" || path === "/v1/embeddings") return "openai-chat"
  if (path === "/v1/responses") return "openai-responses"
  return null
}

/** The one listing both ecosystems call: its path says nothing about which one is asking. */
export function isModelListingPath(path: string): boolean {
  return path === "/v1/models" || path.startsWith("/v1/models/")
}

export function renderErrorBody(
  dialect: Dialect | null,
  status: number,
  rawMessage: string,
  code: string | null,
): ErrorBody {
  const message = redactValue(rawMessage)
  if (isContextOverflow(message, code)) return renderContextOverflow(dialect, message, code)
  if (dialect === "anthropic") {
    return { type: "error", error: { type: anthropicErrorType(status), message } }
  }
  return { error: { message, type: openAiErrorType(status), param: null, code } }
}

/** OpenAI's (and Codex's) machine-readable spelling of "the prompt does not fit the window". */
const CONTEXT_OVERFLOW_CODE = "context_length_exceeded"

/** Anthropic's prose for the same fact; its SDKs and agent harnesses match on it. */
const ANTHROPIC_OVERFLOW_PREFIX = "prompt is too long"

function isContextOverflow(message: string, code: string | null): boolean {
  return code === CONTEXT_OVERFLOW_CODE || message.toLowerCase().includes(ANTHROPIC_OVERFLOW_PREFIX)
}

/**
 * A context overflow is the one failure a client recovers from on its own — compact the transcript
 * and retry — and it can only do that if it recognises one. Whatever status the overflow arrived
 * under (an in-stream `response.failed` has no status of its own and renders as 500), it is the
 * client's request that is too big: `invalid_request_error` in both dialects. The Anthropic shape has
 * no `code`, so the upstream's code rides in the message beside the wording Anthropic's own overflow
 * uses; the OpenAI shape gets `context_length_exceeded` as its code, whichever upstream said it.
 */
function renderContextOverflow(
  dialect: Dialect | null,
  message: string,
  code: string | null,
): ErrorBody {
  if (dialect === "anthropic") {
    // Already Anthropic's own prose (an Anthropic upstream said it): left exactly as written.
    const reworded = message.toLowerCase().startsWith(ANTHROPIC_OVERFLOW_PREFIX)
      ? message
      : `${ANTHROPIC_OVERFLOW_PREFIX}: ${message} (${code ?? CONTEXT_OVERFLOW_CODE})`
    return { type: "error", error: { type: "invalid_request_error", message: reworded } }
  }
  return {
    error: { message, type: "invalid_request_error", param: null, code: CONTEXT_OVERFLOW_CODE },
  }
}

/**
 * The rendered failure, with `error.router` beside the sentence (`router-object.ts`). `requestId`
 * is the transport's own id for the request, echoed so a caller can quote it back to an operator.
 * `consoleUrl` is the console's Accounts page (`reconnect.ts`), named when an account the request
 * needed must be reconnected — in the sentence a person reads, and in `error.router.reconnect`.
 */
export function toErrorResponse(
  error: unknown,
  dialect: Dialect | null,
  requestId: string | null = null,
  consoleUrl: string | null = null,
): ErrorResponse {
  const reconnect = reconnectSentence(
    reconnectOf(error, requestFactsOf(error)?.reconnect),
    consoleUrl,
  )
  const response = renderFailure(error, dialect, reconnect)
  const router = routerErrorObject(error, response.retryAfterSeconds, requestId, consoleUrl)
  return { ...response, body: withRouter(response.body, router) }
}

function withRouter(body: ErrorBody, router: RouterErrorObject): ErrorBody {
  // Narrowed per shape: a spread over the union would not keep each error with its own envelope.
  if ("type" in body) return { ...body, error: { ...body.error, router } }
  return { ...body, error: { ...body.error, router } }
}

function renderFailure(error: unknown, dialect: Dialect | null, suffix = ""): ErrorResponse {
  if (error instanceof ClientCancelledError)
    return {
      status: 499,
      body: renderErrorBody(dialect, 499, error.message, "client_cancelled"),
      retryAfterSeconds: null,
    }
  if (error instanceof RouterShutdownError || error instanceof RequestAdmissionUnavailableError)
    return {
      status: 503,
      body: renderErrorBody(
        dialect,
        503,
        error.message,
        error instanceof RouterShutdownError ? "router_shutdown" : "request_admission_unavailable",
      ),
      retryAfterSeconds: null,
    }
  if (!isRouterError(error)) {
    return {
      status: 500,
      body: renderErrorBody(dialect, 500, INTERNAL_ERROR_MESSAGE, null),
      retryAfterSeconds: null,
    }
  }
  return {
    status: error.status,
    body: renderErrorBody(dialect, error.status, `${error.message}${suffix}`, error.code),
    // Every failure a clock will fix carries the wait it knows about; nothing else invents one.
    retryAfterSeconds:
      error instanceof RetryableRouterError
        ? (error.retryAfterSeconds ??
          (error.status === 429 ? DEFAULT_UNKNOWN_RESET_RETRY_AFTER_SECONDS : null))
        : error instanceof NoHealthyAccountError
          ? (error.retryAfterSeconds ?? null)
          : null,
  }
}

/**
 * A router-authored refusal that is not a thrown `RouterError` — the admin plane's, a missing route,
 * the metrics door — rendered with `error.router` like every other (`router-object.ts`). The
 * sentence and code are the caller's, unchanged.
 */
export function refusalBody(
  dialect: Dialect | null,
  status: number,
  message: string,
  code: string | null,
  verdict: RouterVerdict,
  requestId: string | null,
): ErrorBody {
  return withRouter(
    renderErrorBody(dialect, status, message, code),
    verdictObject(verdict, requestId),
  )
}

/** The wall of a refusal whose request itself is wrong: sending it again unchanged fails alike. */
export const REQUEST_WALL: RouterVerdict = { wall: "request", scope: "request" }

/** What an agent guessing admin paths needs next: where the real ones are written down. */
const ADMIN_NOT_FOUND =
  "Not found: admin routes live under /api/admin and are listed in docs/idea/04-api-keys-and-access.md#admin-api-route-groups"

export function notFoundResponse(
  dialect: Dialect | null,
  requestId: string | null = null,
  path = "",
): ErrorResponse {
  const message = path.startsWith("/api/") ? ADMIN_NOT_FOUND : "Not found"
  return {
    status: 404,
    body: refusalBody(dialect, 404, message, "not_found", REQUEST_WALL, requestId),
    retryAfterSeconds: null,
  }
}

function anthropicErrorType(status: number): string {
  return ANTHROPIC_ERROR_TYPES[status] ?? (status >= 500 ? "api_error" : "invalid_request_error")
}

function openAiErrorType(status: number): string {
  return OPENAI_ERROR_TYPES[status] ?? (status >= 500 ? "server_error" : "invalid_request_error")
}
