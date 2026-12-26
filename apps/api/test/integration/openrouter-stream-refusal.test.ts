import { expect, test } from "bun:test"
import { createLogger } from "../../src/logging/logger"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * An OpenRouter stream is committed on its first `: OPENROUTER PROCESSING` keepalive, before the
 * success peek can read an error behind it (prod 2026-12-26: 3,583 streams in five hours). The one
 * error that followed was logged `upstream_protocol_error` with nothing of what OpenRouter said, and
 * struck the account, as any would have. The same frame must mean the same on both sides of that
 * keepalive. Upstream mocked.
 */

const MODEL = "vendor/model"
const chunk = (fields: object) =>
  `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", model: MODEL, ...fields })}\n\n`

const diedMidAnswer = (error: object) => () =>
  new Response(
    [
      ": OPENROUTER PROCESSING\n\n",
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "partial" } }] }),
      chunk({ error, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  )

async function streamed(error: object) {
  const lines: string[] = []
  const h = harness({
    accounts: [account("or", { provider: "openrouter", cipher: CRYPTOR })],
    responses: [diedMidAnswer(error)],
    logger: createLogger({ level: "warn", write: (line) => lines.push(line) }),
  })
  const response = await h.app.request(
    "/v1/chat/completions",
    post(
      JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
      bearer(),
    ),
  )
  const text = await response.text()
  await settle()
  expect(response.status).toBe(200)
  expect(text).toContain("partial")
  const line = lines
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .find((entry) => entry.msg === "upstream stream failure")
  const row = h.usage.rows[0]
  return { line, row, state: h.health.stateOf("or") }
}

test("a context window that filled up mid-answer is the request's, and strikes nothing", async () => {
  const { line, row, state } = await streamed({
    code: 400,
    message: "maximum context length exceeded",
    metadata: { error_type: "context_length_exceeded" },
  })
  expect(row).toMatchObject({ outcome: "client_error", errorClass: "openrouter:request-refused" })
  expect(state.breaker).toMatchObject({ status: "active", consecutiveFailures: 0 })
  expect(line?.upstreamMessage).toBe("maximum context length exceeded")
})

test("a provider's throttle met mid-answer holds that model and leaves the account serving", async () => {
  const { row, state } = await streamed({ code: 429, message: "Rate limit exceeded" })
  expect(row).toMatchObject({
    outcome: "quota_exhausted",
    errorClass: "openrouter:upstream-throttle",
  })
  expect(state.breaker).toMatchObject({ status: "active", consecutiveFailures: 0 })
  expect(state.refusedModels?.get(MODEL)?.reason).toBe("rate-limited")
})

test("a provider that died still strikes, and the line says what OpenRouter said", async () => {
  const { line, row, state } = await streamed({ code: 502, message: "Provider disconnected" })
  expect(row).toMatchObject({ outcome: "upstream_error", errorClass: "upstream_protocol_error" })
  expect(state.breaker.consecutiveFailures).toBe(1)
  expect(line).toMatchObject({
    errorClass: "upstream_protocol_error",
    upstreamMessage: "Provider disconnected",
  })
})
