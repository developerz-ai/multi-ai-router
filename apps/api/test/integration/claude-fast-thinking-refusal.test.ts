import { expect, test } from "bun:test"
import { fastRouter } from "./claude-fast-harness"
import { bearer, post, settle } from "./harness"

test.each([
  {
    thinking: { type: "adaptive" },
    upstream: "adaptive thinking is not supported on this model",
    signal: "claude-sdk:adaptive-thinking-unsupported",
    guidance: "the requested model does not support adaptive thinking",
  },
  {
    thinking: { type: "enabled" },
    upstream: "thinking.enabled.budget_tokens: Field required",
    signal: "claude-sdk:thinking-budget-required",
    guidance: "thinking.budget_tokens is required when thinking.type is enabled",
  },
])("fast Messages reports $signal as an actionable client error", async (example) => {
  const h = fastRouter(() =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message: example.upstream } },
      { status: 400 },
    ),
  )
  const response = await h.app.request(
    "/v1/messages",
    post(
      JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 2048,
        messages: [{ role: "user", content: "hello" }],
        thinking: example.thinking,
      }),
      bearer(),
    ),
  )

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: {
      message: example.guidance,
      router: { wall: "request", signal: example.signal, retryable: false },
    },
  })
  expect(h.sent).toHaveLength(1)
  expect(h.sent[0]?.thinking).toEqual(example.thinking)
  await settle()
  expect(h.usage.rows).toMatchObject([{ outcome: "client_error", httpStatus: 400 }])
})
