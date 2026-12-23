import { describe, expect, test } from "bun:test"
import type { Dialect, ProviderId } from "@multi-ai-router/core"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * Usage shapes that differ by vendor, through the data plane to the recorded row and the wire cost.
 * The numbers are the vendors' own published examples; every upstream is mocked.
 */

interface Upstream {
  readonly provider: ProviderId
  readonly model: string
  readonly usage: object
  readonly dialect?: Dialect
}

async function attempt(upstream: Upstream, path: string, stream = false) {
  const { provider, model, usage, dialect = "openai-chat" } = upstream
  const whole =
    dialect === "anthropic"
      ? {
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage,
        }
      : {
          id: "gen-1",
          model,
          choices: [
            { index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } },
          ],
          usage,
        }
  const frames = [
    { id: "gen-1", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] },
    { id: "gen-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { id: "gen-1", choices: [], usage },
  ]
  const { app, usage: sink } = harness({
    accounts: [account("a1", { provider, dialect, cipher: CRYPTOR })],
    responses: [
      () =>
        stream
          ? new Response(
              `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            )
          : Response.json(whole),
    ],
  })
  const body = { model, max_tokens: 64, messages: [{ role: "user", content: "hi" }], stream }
  const res = await app.request(path, post(JSON.stringify(body), bearer()))
  const text = await res.text()
  await settle()
  return { text, row: sink.rows.at(-1) }
}

describe("reasoning a vendor bills outside completion_tokens", () => {
  // docs.x.ai's chat-completions example: 32 prompt + 9 completion + 94 reasoning = 135.
  const xai: Upstream = {
    provider: "xai",
    model: "grok-4.5",
    usage: {
      prompt_tokens: 32,
      completion_tokens: 9,
      total_tokens: 135,
      completion_tokens_details: { reasoning_tokens: 94 },
    },
  }

  test("xAI: the row counts and prices it, and the relayed body is untouched", async () => {
    const { text, row } = await attempt(xai, "/v1/chat/completions")
    // (32 x $2 + 103 x $6) / 1M.
    expect(row).toMatchObject({ tokensIn: 32, tokensOut: 103, costEstimate: "0.000682" })
    expect((JSON.parse(text) as { usage: object }).usage).toEqual(xai.usage)
  })

  test("xAI, translated: the client reads the same output and the same cost", async () => {
    const { text } = await attempt(xai, "/v1/messages")
    expect((JSON.parse(text) as { usage: object }).usage).toMatchObject({
      input_tokens: 32,
      output_tokens: 103,
      cost: 0.000682,
    })
  })

  test("Gemini, streamed: thinking stated only in the total is counted", async () => {
    const usage = { prompt_tokens: 758, completion_tokens: 102, total_tokens: 1725 }
    const { row } = await attempt(
      { provider: "gemini", model: "gemini-3.1-flash-lite", usage },
      "/v1/chat/completions",
      true,
    )
    expect(row).toMatchObject({ tokensIn: 758, tokensOut: 967 })
  })
})

test("Together: a top-level cached_tokens is priced at the cached rate", async () => {
  const usage = {
    prompt_tokens: 100_000,
    completion_tokens: 100,
    total_tokens: 100_100,
    cached_tokens: 90_000,
  }
  const { row } = await attempt(
    { provider: "together", model: "zai-org/GLM-5.3", usage },
    "/v1/chat/completions",
  )
  // (10k x $1.40 + 90k x $0.26 + 100 x $4.40) / 1M.
  expect(row).toMatchObject({
    tokensIn: 10_000,
    cacheReadTokens: 90_000,
    costEstimate: "0.037840",
  })
})

test("an Anthropic-shaped answer whose cache counts are null keeps its tokens", async () => {
  const usage = {
    input_tokens: 1200,
    output_tokens: 30,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
  }
  const { row } = await attempt(
    { provider: "anthropic-compatible", model: "m", usage, dialect: "anthropic" },
    "/v1/messages",
  )
  expect(row).toMatchObject({
    tokensIn: 1200,
    tokensOut: 30,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })
})
