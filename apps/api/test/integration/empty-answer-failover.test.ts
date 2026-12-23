import { describe, expect, test } from "bun:test"
import type { Dialect } from "@multi-ai-router/core"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * An upstream that answers `200` and then ends with nothing in it has not answered: no byte, or a
 * stream that only opened (`message_start`, `response.created`). Broken by a reset, that failed over;
 * closed politely, the same failure was committed, and the client got an empty `200` with a healthy
 * account standing by. Nothing had reached the client, so the chain is still open.
 */

const data = (event: string | null, body: unknown) =>
  `${event === null ? "" : `event: ${event}\n`}data: ${JSON.stringify(body)}\n\n`

const WIRE: Readonly<
  Record<
    Dialect,
    {
      readonly provider: "anthropic-api" | "openai-compatible" | "openai-api"
      readonly path: string
      readonly request: Record<string, unknown>
      /** What opens a stream and carries no output; openai-chat has none. */
      readonly opening: string
      readonly answer: string
    }
  >
> = {
  anthropic: {
    provider: "anthropic-api",
    path: "/v1/messages",
    request: { max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    opening: data("message_start", {
      type: "message_start",
      message: { id: "m", type: "message", role: "assistant", model: "m", content: [] },
    }),
    answer:
      data("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "hello" },
      }) + data("message_stop", { type: "message_stop" }),
  },
  "openai-chat": {
    provider: "openai-compatible",
    path: "/v1/chat/completions",
    request: { messages: [{ role: "user", content: "hi" }] },
    opening: "",
    answer: `${data(null, {
      id: "c",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }],
    })}data: [DONE]\n\n`,
  },
  "openai-responses": {
    provider: "openai-api",
    path: "/v1/responses",
    request: { input: "hi" },
    opening: data("response.created", {
      type: "response.created",
      response: { id: "r", object: "response", status: "in_progress", output: [] },
    }),
    answer: data("response.output_text.delta", {
      type: "response.output_text.delta",
      item_id: "i",
      output_index: 0,
      delta: "hello",
    }),
  },
}
const DIALECTS = Object.keys(WIRE) as Dialect[]

const reply = (body: string | null, type: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": type } })
const SSE = "text/event-stream"

async function ask(dialect: Dialect, stream: boolean, responses: (() => Response)[], seats = 2) {
  const { provider, path, request } = WIRE[dialect]
  const h = harness({
    accounts: ["a", "b"]
      .slice(0, seats)
      .map((id) => account(id, { provider, dialect, cipher: CRYPTOR })),
    responses,
  })
  const response = await h.app.request(
    path,
    post(JSON.stringify({ model: "m", stream, ...request }), bearer()),
  )
  const text = await response.text()
  await settle()
  return { ...h, response, text }
}

describe("a 200 that ends with no answer in it, failure case first", () => {
  for (const dialect of DIALECTS) {
    const { opening, answer } = WIRE[dialect]
    const nothing: [string, string | null][] = [
      ["no byte", ""],
      ["no body", null],
    ]
    if (opening !== "") nothing.push(["only its opening frame", opening])
    for (const [what, body] of nothing)
      test(`${dialect}: a stream with ${what} fails over, and the client sees one answer`, async () => {
        const { response, text, upstream, usage, health } = await ask(dialect, true, [
          reply(body, SSE),
          reply(opening + answer, SSE),
        ])

        expect(response.status).toBe(200)
        expect(text).toBe(opening + answer)
        expect(upstream.calls).toHaveLength(2)
        expect(usage.rows[0]).toMatchObject({
          outcome: "upstream_error",
          errorClass: "upstream_incomplete",
          httpStatus: 200,
        })
        for (const id of ["a", "b"]) expect(health.stateOf(id).inFlight).toBe(0)
      })
  }

  test("openai-chat: a stream of nothing but its terminator fails over too", async () => {
    const { answer } = WIRE["openai-chat"]
    const { text, upstream } = await ask("openai-chat", true, [
      reply("data: [DONE]\n\n", SSE),
      reply(answer, SSE),
    ])
    expect(text).toBe(answer)
    expect(upstream.calls).toHaveLength(2)
  })

  test("a non-streamed answer with no byte fails over", async () => {
    const whole = JSON.stringify({ id: "c", object: "chat.completion", choices: [] })
    const { text, upstream } = await ask("openai-chat", false, [
      reply("", "application/json"),
      reply(whole, "application/json"),
    ])
    expect(text).toBe(whole)
    expect(upstream.calls).toHaveLength(2)
  })

  test("with nobody left it is a 503 with a Retry-After, never an empty 200", async () => {
    const { response, text } = await ask("anthropic", true, [reply("", SSE)], 1)
    expect(response.status).toBe(503)
    expect(response.headers.get("retry-after")).not.toBeNull()
    expect(JSON.parse(text)).toMatchObject({
      type: "error",
      error: { router: { wall: "capacity", retryable: true } },
    })
  })
})
