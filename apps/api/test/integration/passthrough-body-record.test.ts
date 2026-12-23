import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * A same-dialect body is the upstream's bytes (non-negotiable 10), so the client gets exactly what
 * the upstream sent — but the usage row is the router's own word, and it must not say `success` for
 * an answer the client did not receive whole. Slice 17's stream sweep (#742): a stream that ended
 * cleanly with no terminal event, a JSON body cut at a clean EOF, a `200` `text/plain` body and a
 * `200` JSON body that is no answer were each relayed and recorded `success`, while the translated
 * path recorded the first as `upstream_incomplete`. The wire stays byte-for-byte; the row tells the
 * truth.
 */

const sse = (frames: readonly string[]) => frames.map((frame) => `${frame}\n\n`).join("")

const anthropicFrame = (type: string, body: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}`

const ANTHROPIC_OPEN = [
  anthropicFrame("message_start", {
    message: {
      id: "m",
      type: "message",
      role: "assistant",
      model: "m",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  }),
  anthropicFrame("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "" },
  }),
  anthropicFrame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "half" } }),
]
const ANTHROPIC_FINISH = anthropicFrame("message_delta", {
  delta: { stop_reason: "end_turn" },
  usage: { output_tokens: 2 },
})

const responsesFrame = (type: string, body: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}`

const RESPONSES_OPEN = [
  responsesFrame("response.created", {
    response: { id: "r", object: "response", status: "in_progress", output: [] },
  }),
  responsesFrame("response.output_text.delta", { item_id: "i", output_index: 0, delta: "half" }),
]
const RESPONSES_COMPLETED = responsesFrame("response.completed", {
  response: {
    id: "r",
    object: "response",
    status: "completed",
    output: [],
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
  },
})

const chatChunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}`

const CHAT_ANSWER = JSON.stringify({
  id: "c",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
})

const ANTHROPIC_ANSWER = JSON.stringify({
  id: "m",
  type: "message",
  role: "assistant",
  model: "m",
  content: [{ type: "text", text: "hello" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 5, output_tokens: 2 },
})

const reply = (body: string, contentType: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": contentType } })

const INGRESS = {
  anthropic: {
    path: "/v1/messages",
    account: () => account("up", { cipher: CRYPTOR }),
    body: (stream: boolean) => ({
      model: "m",
      stream,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    }),
  },
  "openai-responses": {
    path: "/v1/responses",
    account: () =>
      account("up", { provider: "openai-api", dialect: "openai-responses", cipher: CRYPTOR }),
    body: (stream: boolean) => ({ model: "m", stream, input: "hi" }),
  },
  "openai-chat": {
    path: "/v1/chat/completions",
    account: () =>
      account("up", { provider: "openrouter", baseUrl: "https://up.test/api/v1", cipher: CRYPTOR }),
    body: (stream: boolean) => ({
      model: "m",
      stream,
      messages: [{ role: "user", content: "hi" }],
    }),
  },
} as const

type Dialect = keyof typeof INGRESS

async function relay(
  dialect: Dialect,
  stream: boolean,
  upstream: () => Response,
  ingress: Dialect = dialect,
) {
  const { app, usage, health } = harness({
    accounts: [INGRESS[dialect].account()],
    responses: [upstream],
  })
  const response = await app.request(
    INGRESS[ingress].path,
    post(JSON.stringify(INGRESS[ingress].body(stream)), bearer()),
  )
  const text = await response.text()
  await settle()
  return { response, text, rows: usage.rows, health }
}

describe("a passthrough stream that ends cleanly with no terminal event", () => {
  const cases: readonly [Dialect, string][] = [
    ["anthropic", sse(ANTHROPIC_OPEN)],
    ["openai-responses", sse(RESPONSES_OPEN)],
    ["openai-chat", sse([chatChunk({ role: "assistant", content: "half" })])],
  ]
  for (const [dialect, body] of cases) {
    test(`${dialect}: the bytes are the upstream's, the row is upstream_incomplete`, async () => {
      const { response, text, rows, health } = await relay(
        dialect,
        true,
        reply(body, "text/event-stream"),
      )

      expect(response.status).toBe(200)
      expect(text).toBe(body)
      expect(rows.map((row) => [row.outcome, row.errorClass, row.streamed])).toEqual([
        ["upstream_error", "upstream_incomplete", true],
      ])
      // The same verdict the translated path records: no breaker failure, no proof of health.
      expect(health.stateOf("up").breaker.consecutiveFailures).toBe(0)
      expect(health.stateOf("up").inFlight).toBe(0)
    })
  }

  const whole: readonly [Dialect, string, string][] = [
    [
      "anthropic",
      "message_stop",
      sse([...ANTHROPIC_OPEN, ANTHROPIC_FINISH, anthropicFrame("message_stop")]),
    ],
    [
      "anthropic",
      "a stated stop_reason and no message_stop",
      sse([...ANTHROPIC_OPEN, ANTHROPIC_FINISH]),
    ],
    ["openai-responses", "response.completed", sse([...RESPONSES_OPEN, RESPONSES_COMPLETED])],
    ["openai-chat", "[DONE]", sse([chatChunk({ content: "all" }), "data: [DONE]"])],
    [
      "openai-chat",
      "a stated finish_reason and no [DONE]",
      sse([chatChunk({ content: "all" }), chatChunk({}, "stop")]),
    ],
  ]
  for (const [dialect, ending, body] of whole) {
    test(`${dialect}: one ending on ${ending} is whole, and stays a success`, async () => {
      const { text, rows } = await relay(dialect, true, reply(body, "text/event-stream"))

      expect(text).toBe(body)
      // Outcome only: a chat stream that states no usage is `usage_unreported`, a success all the same.
      expect(rows.map((row) => row.outcome)).toEqual(["success"])
    })
  }

  test("a stream cut inside its last frame is upstream_incomplete too", async () => {
    const body = `${sse(ANTHROPIC_OPEN)}event: message_delta\ndata: {"type":"message_de`
    const { text, rows } = await relay("anthropic", true, reply(body, "text/event-stream"))

    expect(text).toBe(body)
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
      ["upstream_error", "upstream_incomplete"],
    ])
  })
})

describe("a non-streamed JSON body cut at a clean EOF", () => {
  const cut = (answer: string) => answer.slice(0, Math.floor(answer.length / 2))

  test("passthrough: the partial bytes reach the client, the row is upstream_incomplete", async () => {
    const body = cut(CHAT_ANSWER)
    const { response, text, rows, health } = await relay(
      "openai-chat",
      false,
      reply(body, "application/json"),
    )

    expect(response.status).toBe(200)
    expect(text).toBe(body)
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
      ["upstream_error", "upstream_incomplete"],
    ])
    expect(health.stateOf("up").inFlight).toBe(0)
  })

  test("anthropic passthrough: the same", async () => {
    const body = cut(ANTHROPIC_ANSWER)
    const { text, rows } = await relay("anthropic", false, reply(body, "application/json"))

    expect(text).toBe(body)
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
      ["upstream_error", "upstream_incomplete"],
    ])
  })

  test("translated: the relay is unchanged, the row is upstream_incomplete", async () => {
    const body = cut(CHAT_ANSWER)
    const { response, text, rows } = await relay(
      "openai-chat",
      false,
      reply(body, "application/json"),
      "anthropic",
    )

    expect(response.status).toBe(200)
    expect(text).toBe(body)
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
      ["upstream_error", "upstream_incomplete"],
    ])
  })

  test("a whole answer stays a success", async () => {
    const { text, rows } = await relay("openai-chat", false, reply(CHAT_ANSWER, "application/json"))

    expect(text).toBe(CHAT_ANSWER)
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([["success", null]])
  })
})

describe("a 200 with no bytes at all", () => {
  for (const [name, dialect, ingress] of [
    ["passthrough", "anthropic", "anthropic"],
    ["translated", "openai-chat", "anthropic"],
  ] as const)
    test(`${name}: the row is upstream_protocol_error, never a success`, async () => {
      const { response, text, rows, health } = await relay(
        dialect,
        false,
        reply("", "application/json"),
        ingress,
      )

      expect(response.status).toBe(200)
      expect(text).toBe("")
      expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
        ["upstream_error", "upstream_protocol_error"],
      ])
      expect(health.stateOf("up").breaker.consecutiveFailures).toBe(0)
    })
})

describe("a 200 text/plain body", () => {
  test("passthrough: the text reaches the client, the row is upstream_protocol_error", async () => {
    const { response, text, rows, health } = await relay(
      "openai-chat",
      false,
      reply("OK", "text/plain; charset=utf-8"),
    )

    expect(response.status).toBe(200)
    expect(text).toBe("OK")
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
      ["upstream_error", "upstream_protocol_error"],
    ])
    expect(health.stateOf("up").breaker.consecutiveFailures).toBe(0)
  })

  test("translated: the same row", async () => {
    const { text, rows } = await relay("openai-chat", false, reply("OK", "text/plain"), "anthropic")

    expect(text).toBe("OK")
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
      ["upstream_error", "upstream_protocol_error"],
    ])
  })

  test("an answer a compatible server labelled text/plain is still a success", async () => {
    const { text, rows } = await relay("openai-chat", false, reply(CHAT_ANSWER, "text/plain"))

    expect(text).toBe(CHAT_ANSWER)
    expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([["success", null]])
  })
})

describe("a 200 JSON body that is not an answer, passthrough", () => {
  const STATUS = JSON.stringify({ status: "ok", message: "service healthy" })
  for (const dialect of ["anthropic", "openai-chat", "openai-responses"] as const) {
    test(`${dialect}: the object reaches the client, the row is upstream_protocol_error`, async () => {
      const { response, text, rows } = await relay(
        dialect,
        false,
        reply(STATUS, "application/json"),
      )

      expect(response.status).toBe(200)
      expect(text).toBe(STATUS)
      expect(rows.map((row) => [row.outcome, row.errorClass])).toEqual([
        ["upstream_error", "upstream_protocol_error"],
      ])
    })
  }
})
