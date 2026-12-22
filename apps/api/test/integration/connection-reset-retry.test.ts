import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * Prod v2.83.1: a connection reset before response headers, with one account in scope, ended the
 * chain at once and the client heard `503 no_healthy_account` — "the operator has no capacity" —
 * when the account was healthy and the provider had dropped one socket. A reset before any byte
 * reached the client is retried on the same account once, after a short wait; a chain whose every
 * attempt failed is `upstream_unavailable`, an upstream fault, never the pool's capacity.
 * The upstream is a mock: the reset is a thrown fetch.
 */

const CHAT = JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] })

function served(): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

function reset(): Promise<Response> {
  return Promise.reject(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))
}

const seat = () => ({
  ...account("solo", { provider: "openai-api", apiKey: "sk-solo", cipher: CRYPTOR }),
  dialect: "openai-chat" as const,
})

describe("a connection reset with one account in scope", () => {
  test("is retried once on the same account: the second attempt serves, 200", async () => {
    let calls = 0
    const { app, upstream, usage } = harness({
      accounts: [seat()],
      responses: [() => (++calls === 1 ? reset() : served())],
      failover: { connectionRetries: 1, connectionRetryMs: 1 },
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()
    await settle()

    expect(res.status).toBe(200)
    expect(upstream.calls).toHaveLength(2)
    expect(usage.rows.map((row) => row.outcome)).toEqual(["upstream_error", "success"])
  })

  test("twice is an upstream fault, never no_healthy_account: 503 upstream_unavailable", async () => {
    const { app, upstream, usage } = harness({
      accounts: [seat()],
      responses: [reset],
      failover: { connectionRetries: 1, connectionRetryMs: 1 },
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    const body = (await res.json()) as { error: { code?: string; type?: string } }
    await settle()

    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).not.toBeNull()
    expect(JSON.stringify(body)).toContain("upstream_unavailable")
    expect(JSON.stringify(body)).not.toContain("no_healthy_account")
    // One retry, bounded: never a third ask.
    expect(upstream.calls).toHaveLength(2)
    expect(usage.rows.every((row) => row.outcome === "upstream_error")).toBe(true)
  })

  test("a lone deadline is held as its own verdict: 504 upstream_timeout, not retried", async () => {
    const { app, upstream } = harness({
      accounts: [seat()],
      responses: [() => Promise.reject(new DOMException("deadline", "TimeoutError"))],
      failover: { connectionRetries: 1, connectionRetryMs: 1 },
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    const body = JSON.stringify(await res.json())
    await settle()

    expect(res.status).toBe(504)
    expect(body).toContain("upstream_timeout")
    expect(upstream.calls).toHaveLength(1)
  })
})

/**
 * Prod, 14 days to 2026-12-22: about 75 requests on their only account were answered the gateway's
 * own `502`/`503`/`504` after 30 to 1500 ms, all on attempt 1. The proxy in front of the provider
 * had lost its socket to the model server: the reset above, one hop further, under the same rule.
 */
describe("a gateway that lost its upstream, with one account in scope", () => {
  const ENVOY =
    "upstream connect error or disconnect/reset before headers. reset reason: connection termination"
  const failover = { connectionRetries: 1, connectionRetryMs: 1, gatewayRetryWithinMs: 3_000 }
  const gateway = (status: number) => new Response(ENVOY, { status })

  const codex = () => ({
    ...account("solo", { provider: "openai-oauth", cipher: CRYPTOR, billing: "subscription" }),
    authMaterial: CRYPTOR.encrypt(
      JSON.stringify({
        accessToken: `e30.${Buffer.from(
          JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
        ).toString("base64url")}.sig`,
      }),
    ),
  })
  const codexServed = () =>
    new Response(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          object: "response",
          model: "gpt-5.6-terra",
          status: "completed",
          output: [],
          usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
        },
      })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )
  const RESPONSES = JSON.stringify({ model: "gpt-5.6-terra", stream: true, input: "hi" })

  const cases = [
    ["openai-oauth 503", codex, 503, 600, "/v1/responses", RESPONSES, codexServed],
    ["openai-oauth 504", codex, 504, 1_500, "/v1/responses", RESPONSES, codexServed],
    [
      "nvidia 502",
      () => account("solo", { provider: "nvidia", cipher: CRYPTOR }),
      502,
      30,
      "/v1/chat/completions",
      CHAT,
      served,
    ],
  ] as const
  for (const [name, seated, status, tookMs, path, body, answer] of cases) {
    test(`${name} after ${tookMs} ms is asked again and served`, async () => {
      let calls = 0
      const { app, upstream, usage, health, clock } = harness({
        accounts: [seated()],
        responses: [
          () => {
            if (++calls > 1) return answer()
            clock.advance(tookMs)
            return gateway(status)
          },
        ],
        failover,
      })

      const res = await app.request(path, post(body, bearer()))
      await res.text()
      await settle()

      expect(res.status).toBe(200)
      expect(upstream.calls).toHaveLength(2)
      expect(usage.rows).toMatchObject([
        { accountId: "solo", attempt: 1, outcome: "upstream_error", httpStatus: status },
        { accountId: "solo", attempt: 1, outcome: "success", httpStatus: 200, responseStatus: 200 },
      ])
      expect(new Set(usage.rows.map((row) => row.correlationId)).size).toBe(1)
      // The served retry cleared the first ask's strike.
      expect(health.stateOf("solo").breaker).toMatchObject({
        status: "active",
        consecutiveFailures: 0,
      })
    })
  }

  test("is timed by its headers: an error body that trails in later is still a lost socket", async () => {
    let calls = 0
    const { app, upstream, clock } = harness({
      accounts: [seat()],
      responses: [
        () => {
          if (++calls > 1) return served()
          clock.advance(100)
          const body = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                clock.advance(failover.gatewayRetryWithinMs)
                controller.enqueue(new TextEncoder().encode(ENVOY))
                controller.close()
              },
            },
            { highWaterMark: 0 },
          )
          return new Response(body, { status: 503 })
        },
      ],
      failover,
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()

    expect(res.status).toBe(200)
    expect(upstream.calls).toHaveLength(2)
  })

  test("a 504 that waited out its own deadline is the answer, never asked again", async () => {
    const { app, upstream, usage, clock } = harness({
      accounts: [seat()],
      responses: [
        () => {
          clock.advance(300_000)
          return gateway(504)
        },
      ],
      failover,
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()
    await settle()

    expect(res.status).toBe(504)
    expect(upstream.calls).toHaveLength(1)
    expect(usage.rows).toHaveLength(1)
  })

  test("a persistent 503 ends in the gateway's own answer: two asks, one strike", async () => {
    const { app, upstream, usage, health } = harness({
      accounts: [seat()],
      responses: [() => gateway(503)],
      failover,
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    const text = await res.text()
    await settle()

    expect(res.status).toBe(503)
    expect(text).toContain("connection termination")
    expect(upstream.calls).toHaveLength(2)
    expect(usage.rows.map((row) => [row.attempt, row.httpStatus, row.outcome])).toEqual([
      [1, 503, "upstream_error"],
      [1, 503, "upstream_error"],
    ])
    expect(health.stateOf("solo").breaker.consecutiveFailures).toBe(1)
    // The request never left its account.
    expect(await (await app.request("/metrics")).text()).not.toContain("router_failovers_total{")
  })

  test("a 503 its driver reads as overload keeps the overload rule, not this one", async () => {
    const { app, upstream, health } = harness({
      accounts: [account("solo", { provider: "gemini", cipher: CRYPTOR })],
      responses: [
        () =>
          Response.json(
            { error: { code: 503, status: "UNAVAILABLE", message: "The model is overloaded." } },
            { status: 503 },
          ),
      ],
      failover: { ...failover, overloadRetries: 0 },
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()

    expect(res.status).toBe(503)
    expect(upstream.calls).toHaveLength(1)
    expect(health.stateOf("solo").breaker.consecutiveFailures).toBe(0)
  })

  test("two accounts: the sibling is asked at once, with no wait", async () => {
    let calls = 0
    const { app, upstream, usage } = harness({
      accounts: [
        account("a", { provider: "nvidia", cipher: CRYPTOR }),
        account("b", { provider: "nvidia", cipher: CRYPTOR }),
      ],
      responses: [() => (++calls === 1 ? gateway(502) : served())],
      // A wait would outlive the test.
      failover: { ...failover, connectionRetryMs: 60_000 },
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()
    await settle()

    expect(res.status).toBe(200)
    expect(upstream.calls).toHaveLength(2)
    expect(usage.rows.map((row) => [row.attempt, row.outcome])).toEqual([
      [1, "upstream_error"],
      [2, "success"],
    ])
    expect(new Set(usage.rows.map((row) => row.accountId)).size).toBe(2)
    expect(await (await app.request("/metrics")).text()).toMatch(
      /router_failovers_total\{[^}]*\} 1\n/,
    )
  })

  test("a client that leaves during the wait is never asked for again", async () => {
    const client = new AbortController()
    const { app, upstream } = harness({
      accounts: [seat()],
      responses: [
        () => {
          setTimeout(() => client.abort(), 5)
          return gateway(503)
        },
      ],
      failover: { ...failover, connectionRetryMs: 60_000 },
    })

    const init = { ...post(CHAT, bearer()), signal: client.signal }
    const res = await Promise.resolve(app.request("/v1/chat/completions", init)).catch(() => null)
    await res?.text()

    expect(upstream.calls).toHaveLength(1)
  })
})
