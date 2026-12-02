import { describe, expect, test } from "bun:test"
import { openAiCompatibleDriver } from "../../../src/providers/drivers/openai-compatible"
import { runAttempt } from "../../../src/services/dataplane/attempt"
import type { FetchLike } from "../../../src/services/dataplane/types"
import type { StreamDeadlines } from "../../../src/services/dataplane/upstream-deadline"
import { account, cipher } from "./fixtures"

/**
 * Only an attempt that got no answer through its proxy brings the account's proxy check forward.
 * Any status an AI provider answered, a client that left, and a direct account never do: a nudge
 * must not become a way to rotate addresses around a provider's limit.
 */

const PROXY = "http://u:pw@proxy.test:3128"

/** Never answers; rejects as fetch does when the request's own signal fires. */
const hang: FetchLike = (request) =>
  new Promise((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
  })

const refused: FetchLike = async () => {
  throw new TypeError("connect ECONNREFUSED proxy.test:3128")
}

const status =
  (code: number): FetchLike =>
  async () =>
    new Response(JSON.stringify({ error: { message: "nope" } }), {
      status: code,
      headers: { "content-type": "application/json" },
    })

async function attempt(
  call: FetchLike,
  options: {
    proxied?: boolean
    timeoutMs?: number
    signal?: AbortSignal
    stream?: StreamDeadlines
  } = {},
) {
  const cryptor = cipher()
  const nudged: string[] = []
  const outcome = await runAttempt({
    plan: {
      account: {
        ...account("acct-1", { provider: "openai-compatible", cipher: cryptor }),
        ...(options.proxied === false ? {} : { egressProxy: cryptor.encrypt(PROXY) }),
      },
      driver: openAiCompatibleDriver,
      dialect: "openai-chat",
      url: new URL("https://upstream.test/v1/chat/completions"),
      upstreamModel: "m",
    },
    method: "POST",
    clientHeaders: new Headers(),
    body: new TextEncoder().encode("{}"),
    timeoutMs: options.timeoutMs ?? 2_000,
    cipher: cryptor,
    fetch: call,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.stream === undefined ? {} : { stream: options.stream }),
    onProxyUnanswered: (id) => void nudged.push(id),
  })
  return { outcome, nudged }
}

describe("a request through an account's proxy that got no answer", () => {
  test("a proxy that cannot be reached nudges that account", async () => {
    const { outcome, nudged } = await attempt(refused)
    expect(outcome).toMatchObject({ kind: "failure", failure: { kind: "connection" } })
    expect(nudged).toEqual(["acct-1"])
  })

  test("a 407 from the proxy itself nudges", async () => {
    const { nudged } = await attempt(status(407))
    expect(nudged).toEqual(["acct-1"])
  })

  test("the attempt deadline expiring before headers nudges", async () => {
    const { outcome, nudged } = await attempt(hang, { timeoutMs: 20 })
    expect(outcome).toMatchObject({ kind: "failure", failure: { kind: "timeout" } })
    expect(nudged).toEqual(["acct-1"])
  })

  test("a streamed attempt's first-byte deadline expiring nudges", async () => {
    const stream = {
      firstByteMs: 20,
      idleMs: 1_000,
      totalMs: 2_000,
      wallHoldMs: 100,
      wallPreambleMaxBytes: 2_097_152,
    }
    const { outcome, nudged } = await attempt(hang, { stream })
    expect(outcome).toMatchObject({ kind: "failure", failure: { kind: "timeout" } })
    expect(nudged).toEqual(["acct-1"])
  })
})

describe("never a nudge", () => {
  test("for a 429 the provider answered through the proxy", async () => {
    const { outcome, nudged } = await attempt(status(429))
    expect(outcome).toMatchObject({ kind: "failure", failure: { status: 429 } })
    expect(nudged).toEqual([])
  })

  test("for a 5xx the provider answered through the proxy", async () => {
    for (const code of [500, 502, 503, 504]) {
      const { outcome, nudged } = await attempt(status(code))
      expect(outcome).toMatchObject({ kind: "failure", failure: { status: code } })
      expect(nudged).toEqual([])
    }
  })

  test("for a client that cancelled", async () => {
    const client = new AbortController()
    const pending = attempt(hang, { signal: client.signal })
    client.abort()
    const { outcome, nudged } = await pending
    expect(outcome).toMatchObject({ kind: "failure", failure: { status: 499 } })
    expect(nudged).toEqual([])
  })

  test("for an account without a proxy, connection failure or timeout alike", async () => {
    expect((await attempt(refused, { proxied: false })).nudged).toEqual([])
    expect((await attempt(hang, { proxied: false, timeoutMs: 20 })).nudged).toEqual([])
  })

  test("for a stream that went silent after its headers arrived", async () => {
    const silent: FetchLike = async () =>
      new Response(new ReadableStream({ start() {} }), {
        headers: { "content-type": "text/event-stream" },
      })
    const stream = {
      firstByteMs: 1_000,
      idleMs: 20,
      totalMs: 2_000,
      wallHoldMs: 1_000,
      wallPreambleMaxBytes: 2_097_152,
    }
    const { outcome, nudged } = await attempt(silent, { stream })
    expect(outcome).toMatchObject({ kind: "failure", failure: { kind: "timeout" } })
    expect(nudged).toEqual([])
  })

  test("for a success", async () => {
    const ok: FetchLike = async () =>
      new Response(JSON.stringify({ choices: [] }), {
        headers: { "content-type": "application/json" },
      })
    const { outcome, nudged } = await attempt(ok)
    expect(outcome.kind).toBe("success")
    expect(nudged).toEqual([])
  })
})
