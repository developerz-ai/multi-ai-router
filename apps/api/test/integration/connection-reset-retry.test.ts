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
