import { afterEach, describe, expect, test } from "bun:test"
import { httpDriver } from "../../src/providers/registry"
import { runAttempt } from "../../src/services/dataplane/attempt"
import type { StreamDeadlines } from "../../src/services/dataplane/upstream-deadline"
import { account, cipher } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post } from "./harness"

/**
 * The streaming deadlines through Bun's real `fetch` and a local stub upstream: the abort reaches
 * the socket, a first-byte expiry is a `timeout` failure (failover-eligible: nothing was sent), and
 * an idle expiry errors the body the relay forwards. Nothing leaves the host.
 */

const openAi = (() => {
  const driver = httpDriver("openai-api")
  if (driver === null) throw new Error("openai-api driver missing")
  return driver
})()

describe("runAttempt against a real socket", () => {
  let server: ReturnType<typeof Bun.serve> | undefined
  afterEach(() => {
    server?.stop(true)
    server = undefined
  })

  function attempt(url: string, stream: StreamDeadlines | undefined, timeoutMs = 60_000) {
    const target = account("a", { provider: "openai-api", baseUrl: url })
    return runAttempt({
      plan: {
        account: target,
        driver: openAi,
        dialect: "openai-chat",
        url: new URL(`${url}/chat/completions`),
        upstreamModel: "m",
      },
      method: "POST",
      clientHeaders: new Headers({ "content-type": "application/json" }),
      body: new TextEncoder().encode('{"model":"m","stream":true}'),
      fetch: (request) => fetch(request),
      cipher: cipher(),
      timeoutMs,
      ...(stream === undefined ? {} : { stream }),
    })
  }

  test("an upstream that never answers is a timeout failure inside the first-byte window", async () => {
    server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) })
    const started = performance.now()
    const outcome = await attempt(server.url.origin, {
      firstByteMs: 150,
      idleMs: 5_000,
      totalMs: 60_000,
      wallHoldMs: 5_000,
      wallPreambleMaxBytes: 2_097_152,
    })
    expect(outcome.kind).toBe("failure")
    expect(outcome.kind === "failure" && outcome.failure.kind).toBe("timeout")
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  test("an upstream that stalls mid-stream errors the relayed body with a TimeoutError", async () => {
    server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: first\n\n"))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    const outcome = await attempt(server.url.origin, {
      firstByteMs: 5_000,
      idleMs: 150,
      totalMs: 60_000,
      wallHoldMs: 5_000,
      wallPreambleMaxBytes: 2_097_152,
    })
    expect(outcome.kind).toBe("success")
    if (outcome.kind !== "success") return
    const reader = outcome.response.body?.getReader()
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("data: first\n\n")
    const failure = await reader?.read().then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure instanceof Error && failure.name).toBe("TimeoutError")
  })

  test("a non-streamed attempt keeps the one total deadline: no first-byte clock", async () => {
    server = Bun.serve({
      port: 0,
      fetch: async () => {
        await Bun.sleep(300)
        return Response.json({ ok: true })
      },
    })
    const outcome = await attempt(server.url.origin, undefined)
    expect(outcome.kind).toBe("success")
  })
})

const STREAM = JSON.stringify({
  model: "claude-opus-5",
  max_tokens: 64,
  stream: true,
  messages: [{ role: "user", content: "hello" }],
})

function sse(): Response {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]
  return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } })
}

describe("the chain: a hung upstream fails over, a stalled stream fails honestly", () => {
  test("no headers inside the first-byte window: the next account serves, the client sees one answer", async () => {
    const setup: { upstream?: ReturnType<typeof harness>["upstream"] } = {}
    const hung = () =>
      new Promise<Response>((_, reject) => {
        const signal = setup.upstream?.calls.at(-1)?.signal
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    const built = harness({
      accounts: [
        account("a", { apiKey: "sk-a", cipher: CRYPTOR }),
        account("b", { apiKey: "sk-b", cipher: CRYPTOR }),
      ],
      responses: [hung, sse],
      upstreamStream: {
        firstByteMs: 100,
        idleMs: 5_000,
        totalMs: 60_000,
        wallHoldMs: 5_000,
        wallPreambleMaxBytes: 2_097_152,
      },
    })
    setup.upstream = built.upstream
    const res = await built.app.request("/v1/messages", post(STREAM, bearer()))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("message_stop")
    expect(built.upstream.calls).toHaveLength(2)
    expect(built.usage.rows.map((row) => row.outcome)).toContain("upstream_timeout")
  })

  test("a stream that stalls after its first bytes is not retried: one call, an upstream_timeout row", async () => {
    const stalled = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
                  // Content, so the stream is committed before it stalls (`success-wall.ts`).
                  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
              ),
            )
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const built = harness({
      accounts: [
        account("a", { apiKey: "sk-a", cipher: CRYPTOR }),
        account("b", { apiKey: "sk-b", cipher: CRYPTOR }),
      ],
      responses: [stalled, sse],
      upstreamStream: {
        firstByteMs: 5_000,
        idleMs: 100,
        totalMs: 60_000,
        wallHoldMs: 5_000,
        wallPreambleMaxBytes: 2_097_152,
      },
    })
    const res = await built.app.request("/v1/messages", post(STREAM, bearer()))
    expect(res.status).toBe(200)
    await res.text().catch(() => "")
    await Bun.sleep(20)
    expect(built.upstream.calls).toHaveLength(1)
    expect(built.usage.rows.at(-1)?.outcome).toBe("upstream_timeout")
  })
})

/**
 * Silence is bounded across the chain, not per account: three silent accounts at the 55 s idle clock
 * was 165 s. The bound decides when the router stops moving on, and since Bun 1.5 also when the
 * client sees a head: Bun.serve now sends the header block at commit, before the first body byte
 * (through 1.4.5 it waited for that byte, so a committed stream that was still silent had told the
 * client nothing yet).
 */
describe("a chain waits out one idle clock of silence, however many accounts are silent", () => {
  const silent = () =>
    new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } })
  const CLOCKS = {
    firstByteMs: 5_000,
    idleMs: 400,
    totalMs: 60_000,
    wallHoldMs: 60,
    wallPreambleMaxBytes: 2_097_152,
  }
  const pool = (n: number) =>
    Array.from({ length: n }, (_, i) => account(`s${i}`, { apiKey: `sk-${i}`, cipher: CRYPTOR }))

  test("the first silent account still fails over, and a sibling that answers serves", async () => {
    const built = harness({ accounts: pool(2), responses: [silent, sse], upstreamStream: CLOCKS })
    const res = await built.app.request("/v1/messages", post(STREAM, bearer()))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain("message_stop")
    expect(built.upstream.calls).toHaveLength(2)
  })

  test("a second silent account is committed and no third asked; the client's head comes with the commit", async () => {
    const built = harness({
      accounts: pool(3),
      responses: [silent, silent, sse],
      upstreamStream: CLOCKS,
    })
    // A real listener: `app.request` hands back a Response object, which is not a head on a socket.
    let committedAt = 0
    const started = performance.now()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const response = await built.app.fetch(request)
        committedAt = performance.now() - started
        return response
      },
    })
    try {
      const res = await fetch(new URL("/v1/messages", server.url), post(STREAM, bearer()))
      const headAt = performance.now() - started

      expect(res.status).toBe(200)
      expect(built.upstream.calls).toHaveLength(2)
      // Committed after one idle clock (400 ms) and one wall hold (60 ms).
      expect(committedAt).toBeGreaterThanOrEqual(380)
      expect(committedAt).toBeLessThan(700)
      // The head goes out with the commit, not with the first body byte.
      expect(headAt - committedAt).toBeLessThan(200)
      // The second silence still runs before the first byte, the router's error event: two idle
      // clocks, never three. Timed at the first chunk, not at the end of the stream.
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      const first = await reader.read()
      const firstByteAt = performance.now() - started
      expect(first.done).toBe(false)
      expect(firstByteAt - committedAt).toBeGreaterThan(200)
      expect(firstByteAt).toBeLessThan(1_150)
      let body = new TextDecoder().decode(first.value)
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
        body += new TextDecoder().decode(chunk.value)
      expect(performance.now() - started).toBeLessThan(1_150)
      expect(body).toContain("event: error")
    } finally {
      server.stop(true)
    }
  })

  test("a slow first byte inside the remaining budget is still served from its own account", async () => {
    const slow = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            await Bun.sleep(150)
            controller.enqueue(new TextEncoder().encode(await sse().text()))
            controller.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const built = harness({ accounts: pool(1), responses: [slow], upstreamStream: CLOCKS })
    const res = await built.app.request("/v1/messages", post(STREAM, bearer()))
    expect(await res.text()).toContain("message_stop")
  })
})

/**
 * Issue #276's fingerprint: a ChatGPT (Codex) stream that stalls after its first frame held the
 * client for the whole 600 s and recorded 0 output tokens. Translated, so through the relay that
 * parses frames, and in both shapes a Codex answer takes: forwarded, and folded into one body.
 */
describe("a stalled Codex stream ends on the idle clock", () => {
  const ACCESS_TOKEN = `eyJhbGciOiJub25lIn0.${Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-codex" } }),
  ).toString("base64url")}.sig`
  const codex = {
    ...account("codex", { provider: "openai-oauth", cipher: CRYPTOR, billing: "subscription" }),
    authMaterial: CRYPTOR.encrypt(JSON.stringify({ accessToken: ACCESS_TOKEN })),
  }
  const stalled = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n',
            ),
          )
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )

  for (const stream of [true, false]) {
    test(`client stream:${stream}: one call, an upstream_timeout row, inside the window`, async () => {
      const built = harness({
        accounts: [codex],
        responses: [stalled],
        upstreamStream: {
          firstByteMs: 5_000,
          idleMs: 100,
          totalMs: 60_000,
          wallHoldMs: 5_000,
          wallPreambleMaxBytes: 2_097_152,
        },
      })
      const started = performance.now()
      const res = await built.app.request(
        "/v1/chat/completions",
        post(
          JSON.stringify({
            model: "gpt-5.5",
            stream,
            messages: [{ role: "user", content: "hello" }],
          }),
          bearer(),
        ),
      )
      await res.text().catch(() => "")
      await Bun.sleep(20)
      expect(performance.now() - started).toBeLessThan(5_000)
      expect(built.upstream.calls).toHaveLength(1)
      // Only a preamble arrived, so either client is still inside the success peek
      // (`success-wall.ts`; a streaming one since 2.53.0): nothing was sent, and it hears an
      // honest 504 instead of a 200 that breaks.
      expect(built.usage.rows.at(-1)).toMatchObject({
        outcome: "upstream_timeout",
        responseStatus: 504,
        streamed: false,
        // Nothing was measured, so nothing is recorded (missing = null).
        tokensOut: null,
      })
      expect(res.status).toBe(504)
    })
  }
})
