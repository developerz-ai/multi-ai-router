import { timingSafeEqual } from "node:crypto"
import { KeyVerificationUnavailableError } from "@multi-ai-router/core"
import { z } from "zod"
import { rateLimitInput } from "../keys/schemas"
import {
  createRateLimiter,
  LiveKeyWindowError,
  type RateLimitDecision,
  type RateLimitedKey,
} from "./limits"

export const KEY_RATE_PATH = "/v1/admit"
export const KEY_RATE_BODY_BYTES = 512
export const keyRateToken = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)
const MAX_WINDOW_SECONDS = 86_400
const admission = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  rateLimitRequests: rateLimitInput.shape.requests,
  rateLimitWindowSeconds: rateLimitInput.shape.windowSeconds,
})
const decision = z.discriminatedUnion("allowed", [
  z.strictObject({ version: z.literal(1), allowed: z.literal(true) }),
  z.strictObject({
    version: z.literal(1),
    allowed: z.literal(false),
    retryAfterSeconds: z.int().min(1).max(MAX_WINDOW_SECONDS),
    resetsAtMs: z.int().min(0).max(8_640_000_000_000_000),
  }),
])

export interface KeyRateAuthorityConfig {
  readonly url: string
  readonly token: string
  readonly timeoutMs: number
}

export type KeyRateCheck = (key: RateLimitedKey, signal?: AbortSignal) => Promise<RateLimitDecision>

/** This protocol never reads inference bodies, only tiny private request and decision envelopes. */
async function readEnvelope(input: Request | Response, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  const reader = input.body?.getReader()
  if (reader === undefined) return undefined
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let bytes = 0
    let text = ""
    for (;;) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > KEY_RATE_BODY_BYTES) return undefined
      text += decoder.decode(chunk.value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
  }
}

export function createKeyRateClient(
  config: KeyRateAuthorityConfig,
  send: (url: URL, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): KeyRateCheck {
  const url = new URL(KEY_RATE_PATH, config.url)
  const headers = {
    authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
  }
  return async (key, caller) => {
    const deadline = AbortSignal.timeout(config.timeoutMs)
    const signal = caller === undefined ? deadline : AbortSignal.any([caller, deadline])
    try {
      signal.throwIfAborted()
      const reply = await send(url, {
        method: "POST",
        redirect: "error",
        headers,
        signal,
        body: JSON.stringify({
          version: 1,
          id: key.id,
          rateLimitRequests: key.rateLimitRequests,
          rateLimitWindowSeconds: key.rateLimitWindowSeconds,
        }),
      })
      if (reply.status === 200) {
        const parsed = decision.safeParse(await readEnvelope(reply, signal))
        if (parsed.success) {
          const value = parsed.data
          return value.allowed
            ? { allowed: true }
            : {
                allowed: false,
                retryAfterSeconds: value.retryAfterSeconds,
                resetsAt: new Date(value.resetsAtMs),
              }
        }
      } else {
        void reply.body?.cancel().catch(() => {})
      }
    } catch {
      // The charge may already have committed. Never retry or use a local window.
      caller?.throwIfAborted()
    }
    throw new KeyVerificationUnavailableError("Shared key admission unavailable")
  }
}

interface AuthorityOptions {
  readonly token: string
  readonly maxKeys: number
  readonly maxPending: number
  readonly timeoutMs: number
  readonly now?: () => number
}

export function createKeyRateAuthority(
  options: AuthorityOptions,
): (request: Request) => Promise<Response> {
  const authorization = Buffer.from(`Bearer ${options.token}`)
  const limiter = createRateLimiter({ strict: true, maxKeys: options.maxKeys })
  // Anchor the epoch once so a wall-clock correction cannot shorten a live budget.
  const epoch = Date.now() - performance.now()
  const now = options.now ?? (() => Math.floor(epoch + performance.now()))
  let pending = 0
  return async (request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== KEY_RATE_PATH)
      return new Response(null, { status: 404 })
    const presented = Buffer.from(request.headers.get("authorization") ?? "")
    if (presented.length !== authorization.length || !timingSafeEqual(presented, authorization))
      return new Response(null, { status: 401 })
    if (pending >= options.maxPending) return new Response(null, { status: 503 })
    pending++
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(options.timeoutMs)])
      const parsed = admission.safeParse(await readEnvelope(request, signal))
      if (!parsed.success) return new Response(null, { status: 400 })
      signal.throwIfAborted()
      const result = limiter.check(parsed.data, now())
      return Response.json(
        result.allowed
          ? { version: 1, allowed: true }
          : {
              version: 1,
              allowed: false,
              retryAfterSeconds: result.retryAfterSeconds,
              resetsAtMs: result.resetsAt.getTime(),
            },
      )
    } catch (error) {
      return new Response(null, { status: error instanceof LiveKeyWindowError ? 503 : 400 })
    } finally {
      pending--
    }
  }
}
