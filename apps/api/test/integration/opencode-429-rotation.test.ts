import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * OpenCode providers share one inference backend and one failure vocabulary (`opencodeRules`):
 * `429 FreeUsageLimitError` with `Retry-After` is `rate-limited`, a timed cooldown — never
 * `exhausted`, never a router `429` while another in-scope seat can serve. The retry happens
 * **before any byte reaches the client**, on a fresh attempt against the next seat, with the same
 * conversation named (`x-opencode-session`, stable across failover).
 */

const FREE_LIMIT_RETRY_AFTER_SECONDS = 75_879

function freeLimit(): Response {
  return Response.json(
    { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } },
    { status: 429, headers: { "retry-after": String(FREE_LIMIT_RETRY_AFTER_SECONDS) } },
  )
}

function served(): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "glm-5.3-flash",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hi" } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

function seat(id: string) {
  return {
    ...account(id, { provider: "opencode-go", cipher: CRYPTOR, billing: "subscription" }),
    dialect: "openai-chat" as const,
  }
}

const CHAT = JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] })

describe("opencode + 429: auto-rotate onto the next pooled seat", () => {
  test("FreeUsageLimitError on one seat: retried on the other, 200, first seat cooling down", async () => {
    let calls = 0
    const { app, upstream, health } = harness({
      accounts: [seat("dz1"), seat("dz2")],
      responses: [() => (++calls === 1 ? freeLimit() : served())],
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()
    await settle()

    expect(res.status).toBe(200)
    expect(upstream.calls).toHaveLength(2)

    // The refused seat's own credential answered first; the retry went to the *other* seat.
    const keys = upstream.calls.map((call) => call.headers.get("authorization"))
    expect(new Set(keys).size).toBe(2)

    // Same conversation named on both attempts; nothing client-supplied.
    const sessions = upstream.calls.map((call) => call.headers.get("x-opencode-session"))
    expect(sessions[0]).not.toBeNull()
    expect(sessions[0]).toBe(sessions[1])

    // `cooling_down`, not `exhausted`: a clock revives it; half-open probe re-tests.
    const refused = keys[0] === "Bearer sk-dz1" ? "dz1" : "dz2"
    const servedBy = keys[1] === "Bearer sk-dz1" ? "dz1" : "dz2"
    expect(refused).not.toBe(servedBy)
    expect(health.stateOf(refused).breaker.status).toBe("cooling_down")
    expect(health.stateOf(refused).breaker.cooldownReason ?? "").not.toBe("exhausted")
    expect(health.stateOf(servedBy).breaker.status).toBe("active")

    // A later request lands on the seat that is still active — rotation persisted.
    const again = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await again.text()
    expect(again.status).toBe(200)
    expect(upstream.calls).toHaveLength(3)
    expect(upstream.calls[2]?.headers.get("authorization")).toBe(`Bearer sk-${servedBy}`)
  })

  test("only router `429` when no in-scope seat can serve, with Retry-After", async () => {
    const { app, upstream } = harness({
      accounts: [seat("dz1"), seat("dz2")],
      responses: [freeLimit],
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    const body = await res.text()
    await settle()

    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).not.toBeNull()
    expect(body).not.toContain("Free usage limit reached")
    // Every in-scope seat was tried once before the honest answer.
    expect(upstream.calls).toHaveLength(2)
  })
})
