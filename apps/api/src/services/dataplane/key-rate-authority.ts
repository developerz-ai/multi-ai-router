import { timingSafeEqual } from "node:crypto"
import { KeyVerificationUnavailableError } from "@multi-ai-router/core"
import { z } from "zod"
import {
  createRightsLedger,
  type RightsRequest,
  rightsReply,
  rightsRequest,
} from "./key-rate-rights"
import type { RateLimitDecision, RateLimitedKey } from "./limits"

export const KEY_RATE_PATH = "/v2/rights"
export const KEY_RATE_BODY_BYTES = 512
export const keyRateToken = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)
export interface KeyRateAuthorityConfig {
  readonly url: string
  readonly token: string
  readonly timeoutMs: number
  readonly rightsLeaseMs?: number
  readonly rightsRefreshMs?: number
}
export type KeyRateCheck = (key: RateLimitedKey) => RateLimitDecision

/** Only tiny private rights envelopes, never inference bodies. */
async function readEnvelope(input: Request | Response, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  const reader = input.body?.getReader()
  if (!reader) return undefined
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

export function createKeyRateAuthority(options: {
  readonly token: string
  readonly maxKeys: number
  readonly maxPending: number
  readonly timeoutMs: number
  readonly now?: () => number
  readonly leaseMs?: number
  readonly batchSize?: number
  readonly maxGrants?: number
}): (request: Request) => Promise<Response> {
  const authorization = Buffer.from(`Bearer ${options.token}`)
  const rights = createRightsLedger({
    maxKeys: options.maxKeys,
    maxGrants: options.maxGrants ?? 4096,
    leaseMs: options.leaseMs ?? 2000,
    batchSize: options.batchSize ?? 32,
  })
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
      const parsed = rightsRequest.safeParse(await readEnvelope(request, signal))
      if (!parsed.success) return new Response(null, { status: 400 })
      signal.throwIfAborted()
      return Response.json(rights.exchange(parsed.data, now()))
    } catch {
      return new Response(null, { status: 503 })
    } finally {
      pending--
    }
  }
}

/** Only the background pump may call this; dispatch receives a synchronous check instead. */
export function createRightsExchange(
  config: KeyRateAuthorityConfig,
  send: (url: URL, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  return async (request: RightsRequest) => {
    const signal = AbortSignal.timeout(config.timeoutMs)
    const response = await send(new URL(KEY_RATE_PATH, config.url), {
      method: "POST",
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new KeyVerificationUnavailableError("Shared key admission unavailable")
    }
    const parsed = rightsReply.safeParse(await readEnvelope(response, signal))
    if (!parsed.success || parsed.data.grant !== request.grant)
      throw new KeyVerificationUnavailableError("Shared key admission unavailable")
    return parsed.data
  }
}
