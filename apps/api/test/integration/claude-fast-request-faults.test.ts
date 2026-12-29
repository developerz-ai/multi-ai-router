import { describe, expect, test } from "bun:test"
import { event, fastRouter, sse, textWire } from "./claude-fast-harness"
import { bearer, post, settle } from "./harness"

/**
 * What one request got wrong, or merely contains, never takes a Claude subscription out of rotation
 * on the fast transport: the pool stays whole and the next client is served.
 */

const POOL = ["a", "b", "c"]

function refusal(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status })
}

function messages(over: Record<string, unknown> = {}): RequestInit {
  return post(
    JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 64,
      messages: [{ role: "user", content: "hello" }],
      ...over,
    }),
    bearer(),
  )
}

const states = (h: ReturnType<typeof fastRouter>): readonly string[] =>
  POOL.map((id) => h.health.stateOf(id).breaker.status)
const WHOLE = POOL.map(() => "active")

describe("a refused request leaves the pool whole", () => {
  for (const place of [401, 403, 429, 529])
    for (const stream of [true, false])
      test(`400 naming messages.${place} is the client's 400 (stream=${stream})`, async () => {
        const h = fastRouter(
          () =>
            refusal(400, "invalid_request_error", `messages.${place}: \`tool_use\` ids were found`),
          POOL,
        )
        const response = await h.app.request("/v1/messages", messages({ stream }))
        await settle()
        expect(response.status).toBe(400)
        expect(h.sent).toHaveLength(1)
        expect(states(h)).toEqual(WHOLE)
      })

  test("a model named after a dead balance exhausts nobody", async () => {
    const model = "claude-credit balance is too low"
    const h = fastRouter(() => refusal(404, "not_found_error", `model: ${model}`), POOL)
    const response = await h.app.request("/v1/messages", messages({ model }))
    await settle()
    expect(response.status).toBe(404)
    expect(await response.text()).toContain(
      "the Claude subscription does not serve the requested model",
    )
    expect(states(h)).toEqual(WHOLE)
  })
})

describe("a status that is about the account still is", () => {
  for (const [status, type, state] of [
    [401, "authentication_error", "needs_reauth"],
    [429, "rate_limit_error", "cooling_down"],
    [529, "overloaded_error", "active"],
  ] as const)
    test(`${status} moves on and leaves the first account ${state}`, async () => {
      let sends = 0
      const h = fastRouter(
        () => (sends++ === 0 ? refusal(status, type, "nope") : sse(textWire)),
        POOL,
      )
      const response = await h.app.request("/v1/messages", messages())
      await settle()
      expect(response.status).toBe(200)
      expect(states(h).filter((held) => held !== "active")).toEqual(
        state === "active" ? [] : [state],
      )
    })
})

/** Fast-only sends a token until 30 s before it expires, so while the keepalive may be renewing it. */
test("a 401 on a token about to be renewed moves on and parks nobody", async () => {
  let sends = 0
  const h = fastRouter(
    () => (sends++ === 0 ? refusal(401, "authentication_error", "nope") : sse(textWire)),
    POOL,
    { fastOnly: true, expiresInMs: 2 * 60_000 },
  )
  const response = await h.app.request("/v1/messages", messages())
  await settle()
  expect(response.status).toBe(200)
  expect(h.sent).toHaveLength(2)
  expect(new Set(h.usage.rows.map((row) => row.accountId)).size).toBe(2)
  expect(states(h)).toEqual(WHOLE)
})

test("a 404 for the model asks the next account, which may serve it", async () => {
  let sends = 0
  const h = fastRouter(
    () =>
      sends++ === 0 ? refusal(404, "not_found_error", "model: claude-opus-5-5") : sse(textWire),
    POOL,
  )
  const response = await h.app.request("/v1/messages", messages())
  await settle()
  expect(response.status).toBe(200)
  expect(h.sent).toHaveLength(2)
  expect(states(h)).toEqual(WHOLE)
})

test("a tool name outside Latin-1 in the history is sent, not failed before the wire", async () => {
  const h = fastRouter(() => sse(textWire), POOL)
  const response = await h.app.request(
    "/v1/messages",
    messages({
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "查询", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] },
      ],
    }),
  )
  await settle()
  expect(response.status).toBe(200)
  expect(h.sent).toHaveLength(1)
  expect(states(h)).toEqual(WHOLE)
})

test("a nonstream answer keeps the context edits a streaming client reads", async () => {
  const context_management = { applied_edits: [{ type: "clear_tool_uses_20250919" }] }
  const wire = textWire.replace(
    event({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 4 },
    }),
    event({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 4 },
      context_management,
    }),
  )
  const h = fastRouter(() => sse(wire))
  const response = await h.app.request("/v1/messages", messages())
  expect(await response.json()).toMatchObject({ context_management })
})
