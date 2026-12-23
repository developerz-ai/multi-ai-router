import { expect, test } from "bun:test"
import { account, jsonResponse } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * OpenRouter answers a provider that died mid-generation, on a non-streamed request, with a `200`:
 * the partial text, `finish_reason: "error"`, and the error on the choice rather than at the top
 * (openrouter.ai/docs/api-reference/errors, read 2026-12-22). It is a wall inside a `2xx`.
 */
const PARTIAL = "The migration is safe to run because"
const died = (error: object = { code: 502, message: "Provider disconnected" }) =>
  jsonResponse(200, {
    id: "gen-1",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: PARTIAL },
        finish_reason: "error",
        error,
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 7 },
  })
const whole = () =>
  jsonResponse(200, {
    id: "gen-2",
    object: "chat.completion",
    choices: [
      { index: 0, message: { role: "assistant", content: "whole answer" }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  })

const router = (ids: readonly string[], responses: (() => Response)[]) =>
  harness({
    accounts: ids.map((id) =>
      account(id, { provider: "openrouter", apiKey: "sk-or", cipher: CRYPTOR }),
    ),
    responses,
  })
const throttled = () =>
  died({
    code: 429,
    message: "Provider returned error",
    metadata: {
      error_type: "rate_limit_exceeded",
      raw: "claude-opus-5 is temporarily rate-limited upstream",
    },
  })
const chatBody = JSON.stringify({
  model: "claude-opus-5",
  messages: [{ role: "user", content: "hello" }],
})

test("a generation that died mid-answer fails over, translated or not", async () => {
  for (const [path, body] of [
    ["/v1/messages", undefined],
    ["/v1/chat/completions", chatBody],
  ] as const) {
    const { app, usage } = router(["or-1", "or-2"], [() => died(), whole])
    const res = await app.request(path, post(body, bearer()))
    const text = await res.text()
    await settle()

    expect(res.status).toBe(200)
    expect(text).toContain("whole answer")
    expect(text).not.toContain(PARTIAL)
    expect(usage.rows.map((row) => row.outcome)).toEqual(["upstream_error", "success"])
  }
})

test("with no account left the client hears an error, never the partial text as an answer", async () => {
  const { app, usage } = router(["or-1"], [() => died()])
  const res = await app.request("/v1/messages", post(undefined, bearer()))
  const text = await res.text()
  await settle()

  expect(res.status).toBe(503)
  expect(JSON.parse(text).type).toBe("error")
  expect(text).not.toContain(PARTIAL)
  expect(usage.rows.map((row) => row.outcome)).toEqual(["upstream_error"])
})

test("a refusal stated on the choice keeps its own meaning: a throttle is a 429, not an outage", async () => {
  const { app, usage } = router(["or-1"], [throttled])
  const res = await app.request("/v1/chat/completions", post(chatBody, bearer()))
  await res.text()
  await settle()

  expect(res.status).toBe(429)
  expect(res.headers.get("retry-after")).not.toBeNull()
  expect(usage.rows.map((row) => row.outcome)).toEqual(["quota_exhausted"])
})

test("a prompt or an answer too long for the model is the request's own, asked of one account", async () => {
  for (const error_type of ["context_length_exceeded", "max_tokens_exceeded"]) {
    const tooLong = () =>
      died({ code: 400, message: "Provider returned error", metadata: { error_type } })
    const { app, upstream, usage } = router(["or-1", "or-2"], [tooLong])
    const res = await app.request("/v1/messages", post(undefined, bearer()))
    const text = await res.text()
    await settle()

    expect(res.status).toBe(400)
    expect(JSON.parse(text).error.type).toBe("invalid_request_error")
    expect(upstream.calls).toHaveLength(1)
    expect(usage.rows.map((row) => row.outcome)).toEqual(["client_error"])
  }
})

test("a chat client finds the error where its SDK looks, with none of the partial answer", async () => {
  const { app } = router(
    ["or-1"],
    [
      () =>
        died({ code: 400, message: "too long", metadata: { error_type: "max_tokens_exceeded" } }),
    ],
  )
  const res = await app.request("/v1/chat/completions", post(chatBody, bearer()))
  const body = JSON.parse(await res.text())
  await settle()

  expect(res.status).toBe(400)
  expect(body.error.message).toBe("too long")
  expect(body.choices).toBeUndefined()
})
