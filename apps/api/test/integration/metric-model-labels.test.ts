import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, MESSAGE, post, settle } from "./harness"

/**
 * The `model` label over HTTP on an account that declares no models, so routing admits any name.
 * Twenty invented names used to mint 360 series lines, across the request, duration and cost-basis
 * metrics.
 */
const notFound = () =>
  Response.json(
    { type: "error", error: { type: "not_found_error", message: "model: nope" } },
    { status: 404 },
  )
const answered = () =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-6",
    content: [{ type: "text", text: "hi" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
  })
const ask = (model: string) =>
  post(JSON.stringify({ ...(JSON.parse(MESSAGE) as object), model }), bearer())

function passthrough(responses: readonly (() => Response)[]) {
  return harness({
    accounts: [account("acct-1", { apiKey: "sk-one", cipher: CRYPTOR })],
    responses,
    maxAttempts: 1,
  })
}

describe("the model label on an account that accepts any name", () => {
  test("names a client invents share one series", async () => {
    const { app } = passthrough(Array.from({ length: 20 }, () => notFound))
    for (let i = 0; i < 20; i++) {
      const res = await app.request("/v1/messages", ask(`invented-${i}`))
      expect(res.status).toBe(404)
      await res.text()
    }
    await settle()

    const body = await (await app.request("/metrics")).text()
    expect(body).not.toContain("invented-")
    expect(body).toMatch(/router_requests_total\{[^}]*model="other"[^}]*\} 20/)
    expect(body).toMatch(/router_cost_basis_total\{[^}]*model="other"[^}]*\} 20/)
  })

  test("a model it really serves keeps its name, on the failures after the answer too", async () => {
    const { app } = passthrough([answered, notFound])
    for (let i = 0; i < 2; i++) {
      await (await app.request("/v1/messages", ask("claude-opus-5-6"))).text()
    }
    await settle()

    const body = await (await app.request("/metrics")).text()
    expect(body).not.toContain('model="other"')
    for (const series of [
      /router_requests_total\{[^}]*model="claude-opus-5-6"[^}]*outcome="success"\} 1/,
      /router_requests_total\{[^}]*model="claude-opus-5-6"[^}]*outcome="client_error"\} 1/,
      /router_tokens_total\{[^}]*model="claude-opus-5-6",direction="output"\} 2/,
    ]) {
      expect(body).toMatch(series)
    }
  })
})
