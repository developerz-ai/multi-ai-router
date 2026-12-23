import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * Sweep 101, 10.1 + 04.1 + 10.7, end to end through the data plane: what a wording verdict does to
 * the account and to the client. Upstreams are mocks answering the prod shapes (redacted).
 */

/** Prod, kimi account `80dfa451`, 2026-11-09..10: 5 parks at `exhausted`, 28 client `402`s. */
function kimiWeekly429(): Response {
  return Response.json(
    {
      type: "error",
      error: {
        type: "exceeded_current_quota_error",
        message:
          "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription",
      },
    },
    { status: 429 },
  )
}

function kimi(id: string) {
  return { ...account(id, { provider: "kimi", cipher: CRYPTOR }), dialect: "anthropic" as const }
}

describe("10.1 — Kimi's weekly window is a cooldown, never a 402", () => {
  test("client gets 429 + Retry-After, the row is quota_exhausted, the account cools instead of parking", async () => {
    const { app, usage, health } = harness({ accounts: [kimi("k1")], responses: [kimiWeekly429] })

    const res = await app.request("/v1/messages", post(undefined, bearer()))
    const body = await res.text()
    await settle()

    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).not.toBeNull()
    expect(body).not.toContain("credits_exhausted")
    expect(usage.rows).toHaveLength(1)
    expect(usage.rows[0]?.outcome).toBe("quota_exhausted")
    expect(health.stateOf("k1").breaker.status).toBe("cooling_down")
  })
})

describe("04.1 — an upstream echoing the client's model name parks nothing", () => {
  test("anthropic-api 404 `model: credit balance is too low`: client error, account stays active", async () => {
    const echo = () =>
      Response.json(
        {
          type: "error",
          error: { type: "not_found_error", message: "model: credit balance is too low" },
        },
        { status: 404 },
      )
    const { app, usage, health, upstream } = harness({
      accounts: [account("a1", { cipher: CRYPTOR }), account("a2", { cipher: CRYPTOR })],
      responses: [echo],
    })

    const res = await app.request(
      "/v1/messages",
      post(
        JSON.stringify({
          model: "credit balance is too low",
          max_tokens: 8,
          messages: [{ role: "user", content: "hi" }],
        }),
        bearer(),
      ),
    )
    await res.text()
    await settle()

    expect(res.status).toBe(404)
    // A bad request is bad at every account: the chain stops at the first, and parks neither.
    expect(upstream.calls).toHaveLength(1)
    expect(usage.rows.map((row) => row.outcome)).toEqual(["client_error"])
    for (const id of ["a1", "a2"]) expect(health.stateOf(id).breaker.status).toBe("active")
  })
})

describe("10.7 — an opencode-go key the plan does not cover is never answered as a 502", () => {
  function seat(id: string) {
    return {
      ...account(id, { provider: "opencode-go", cipher: CRYPTOR, billing: "subscription" }),
      dialect: "openai-chat" as const,
    }
  }
  const notEntitled = () =>
    Response.json(
      {
        error: {
          type: "permission_error",
          message:
            "Go Teams covers workspace members, not service accounts. Use a personal API key to call Go models.",
        },
      },
      { status: 403 },
    )

  test("the seat is parked for a human and the client is not told the credential failed", async () => {
    const { app, health } = harness({ accounts: [seat("go1")], responses: [notEntitled] })

    const res = await app.request(
      "/v1/chat/completions",
      post(
        JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] }),
        bearer(),
      ),
    )
    const body = await res.text()
    await settle()

    expect(res.status).not.toBe(502)
    expect(body).not.toContain("upstream_auth")
    expect(health.stateOf("go1").breaker.status).toBe("exhausted")
  })
})

describe("a wall worded under another refusal's status, end to end", () => {
  const chat = (model: string) =>
    post(JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }), bearer())
  const completion = () =>
    Response.json({
      id: "chatcmpl_1",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })

  test("an Anthropic key at its own spend limit hands the request to its sibling", async () => {
    const limited = () =>
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "You have reached your specified API usage limits. You will regain access on 2026-01-05 at 00:00 UTC.",
          },
        },
        { status: 400 },
      )
    const served = () =>
      Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    const { app, health, upstream } = harness({
      accounts: [account("a1", { cipher: CRYPTOR }), account("a2", { cipher: CRYPTOR })],
      responses: [limited, served],
    })

    const res = await app.request("/v1/messages", post(undefined, bearer()))
    await res.text()
    await settle()

    expect(res.status).toBe(200)
    expect(upstream.calls).toHaveLength(2)
    const states = ["a1", "a2"].map((id) => health.stateOf(id).breaker)
    expect(states.map(({ status }) => status).sort()).toEqual(["active", "cooling_down"])
    expect(states.find(({ status }) => status === "cooling_down")?.cooldownUntil).toEqual(
      new Date("2026-01-05T00:00:00.000Z"),
    )
  })

  test.each([402, 429])("Gemini's depleted prepay balance on a %d is a 402", async (status) => {
    const depleted = () =>
      Response.json(
        [
          {
            error: {
              code: status,
              message: "Your prepayment credits are depleted.",
              status: "RESOURCE_EXHAUSTED",
            },
          },
        ],
        { status },
      )
    const { app, health } = harness({
      accounts: [account("g", { provider: "gemini", cipher: CRYPTOR })],
      responses: [depleted],
    })

    const res = await app.request("/v1/chat/completions", chat("gemini-3.8-flash"))
    await res.text()
    await settle()

    expect(res.status).toBe(402)
    expect(res.headers.get("retry-after")).toBeNull()
    expect(health.stateOf("g").breaker.status).toBe("exhausted")
  })

  test("a model an OpenAI project may not use parks no key in the pool", async () => {
    const gated = () =>
      Response.json(
        {
          error: {
            message: "Project `proj_test` does not have access to model `gpt-6-pro`",
            type: "invalid_request_error",
            param: null,
            code: "model_not_found",
          },
        },
        { status: 403 },
      )
    const ids = ["o1", "o2"]
    const { app, health } = harness({
      accounts: ids.map((id) =>
        account(id, { provider: "openai-api", dialect: "openai-chat", cipher: CRYPTOR }),
      ),
      responses: [gated, gated, completion],
    })

    const refused = await app.request("/v1/chat/completions", chat("gpt-6-pro"))
    expect(refused.status).toBe(403)
    await refused.text()
    await settle()
    for (const id of ids) expect(health.stateOf(id).breaker.status).toBe("active")

    const next = await app.request("/v1/chat/completions", chat("gpt-5"))
    expect(next.status).toBe(200)
    await next.text()
  })
})
