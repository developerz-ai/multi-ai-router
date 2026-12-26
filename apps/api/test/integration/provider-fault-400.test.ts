import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post } from "./harness"

/**
 * A provider's `400` that is not about the request. Read as the client's mistake, each of these ended
 * the chain with healthy accounts unasked:
 *
 * - Prod, 2026-12-26 10:07Z, pool `legald-article-writer`, model `free`: Gemini failed, then Groq
 *   refused after 7 and 8 s what `openai/gpt-oss-120b` had just written, a bad tool call. 35 requests in
 *   the week before ended on one, none served.
 * - Prod, 2026-12-19 16:08Z to 12-21 15:11Z: NVIDIA's own deployment of `nemotron-3-ultra` was down and
 *   refused 57 requests in a row, while the same key's `nemotron-3.5-lightning` answered 1079.
 *
 * Through the data plane, with the real drivers reading the real bodies. Upstream mocked, in call
 * order.
 */

const GROQ_MODEL = "openai/gpt-oss-120b"

/** Groq's own body. Messages as our logs hold them; `code` and `failed_generation` as Groq sends them. */
const refusal = (code: string | undefined, message: string) => ({
  error: {
    message,
    type: "invalid_request_error",
    ...(code === undefined ? {} : { code, failed_generation: '{"name": "commentary"}' }),
  },
})
const badTool = refusal(
  "tool_use_failed",
  "Tool call validation failed: tool call validation failed: attempted to call tool 'commentary' which was not in request.tools",
)
const badArguments = refusal(
  "tool_use_failed",
  "Tool call validation failed: tool call validation failed: parameters for tool submit_article did not match schema: errors: [missing properties: 'sources']",
)
const badJson = refusal(
  "json_validate_failed",
  "Failed to generate JSON. Please adjust your prompt. See 'failed_generation' for more details.",
)

type Reply = () => Response
const status =
  (code: number, body: object): Reply =>
  () =>
    Response.json(body, { status: code })
const unavailable = status(503, {
  error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" },
})
const timedOut: Reply = () => {
  throw new DOMException("The operation timed out.", "TimeoutError")
}
const ok = status(200, {
  id: "chatcmpl_1",
  object: "chat.completion",
  created: 1,
  model: "served",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
})
/** An event stream of these frames, on a `200`. */
const stream =
  (...frames: object[]): Reply =>
  () =>
    new Response(
      [...frames.map((frame) => JSON.stringify(frame)), "[DONE]"]
        .map((data) => `data: ${data}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    )

/** Each account's own `free`, as in prod: the two NVIDIA keys name different models. */
const MODELS = {
  gemini: "gemini-3.8-flash",
  groq: GROQ_MODEL,
  nvidia: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia-2": "nvidia/nemotron-3.5-lightning-30b-a3b",
} as const
type AccountId = keyof typeof MODELS

/** The pool, walked in this order; `model: free` is each account's own alias. */
function setup(ids: readonly AccountId[], responses: Reply[]) {
  const h = harness({
    accounts: ids.map((id) =>
      account(id, {
        provider: id === "nvidia-2" ? "nvidia" : id,
        baseUrl: `https://${id}.test/v1`,
        cipher: CRYPTOR,
        modelAliases: { free: MODELS[id] },
      }),
    ),
    pools: [
      {
        id: "p",
        name: "p",
        policy: "priority-failover",
        kind: "inference",
        members: ids.map((accountId, priority) => ({ accountId, priority })),
      },
    ],
    scope: "pools",
    poolIds: ["p"],
    maxAttempts: 8,
    responses,
  })
  return {
    ...h,
    ask: async (more: object = {}) => {
      const from = h.upstream.calls.length
      const body = { model: "free", messages: [{ role: "user", content: "write it" }], ...more }
      const res = await h.app.request("/v1/chat/completions", post(JSON.stringify(body), bearer()))
      const text = await res.text()
      const asked = h.upstream.calls.slice(from).map(({ url }) => new URL(url).host.split(".")[0])
      return { status: res.status, text, asked }
    },
    /** What the refusal left on the account: nothing, or the next request would pass it over. */
    untouched: (id: AccountId = "groq") => {
      const { breaker, hungModels, refusedModels } = h.health.stateOf(id)
      expect(breaker).toMatchObject({ status: "active", consecutiveFailures: 0 })
      expect(hungModels?.size ?? 0).toBe(0)
      expect(refusedModels?.size ?? 0).toBe(0)
    },
  }
}

describe("a 400 about what the model wrote", () => {
  test.each([
    ["444ff947: Gemini timed out, then a tool nobody offered", timedOut, badTool],
    ["8936d2cd: Gemini unavailable, then arguments off the schema", unavailable, badArguments],
    ["JSON that is not JSON", unavailable, badJson],
  ])("%s: the next account serves", async (_name, first, body) => {
    const pool = setup(["gemini", "groq", "nvidia"], [first, status(400, body), ok])
    expect(await pool.ask()).toMatchObject({ status: 200, asked: ["gemini", "groq", "nvidia"] })
    pool.untouched()
    expect(pool.usage.rows.at(-2)).toMatchObject({ httpStatus: 400, outcome: "client_error" })
  })

  test("is no strike, however often: Groq is still asked first", async () => {
    const pool = setup(
      ["groq", "nvidia"],
      Array.from({ length: 5 }, () => [status(400, badTool), ok]).flat(),
    )
    for (let i = 0; i < 5; i += 1)
      expect(await pool.ask()).toMatchObject({ status: 200, asked: ["groq", "nvidia"] })
    pool.untouched()
  })

  test("inside a 200 stream, before any output, reads the same", async () => {
    const inStream = { error: { ...badTool.error, status_code: 400 } }
    const chunk = (delta: object, finish_reason: string | null) => ({
      id: "chatcmpl_1",
      object: "chat.completion.chunk",
      created: 1,
      model: "served",
      choices: [{ index: 0, delta, finish_reason }],
    })
    const served = stream(
      chunk({ role: "assistant", content: "from nvidia" }, null),
      chunk({}, "stop"),
    )
    const pool = setup(["groq", "nvidia"], [stream(inStream), served])
    const answer = await pool.ask({ stream: true })
    expect(answer).toMatchObject({ status: 200, asked: ["groq", "nvidia"] })
    // NVIDIA's stream whole, and nothing of Groq's.
    expect(answer.text).toBe(await served().text())
    pool.untouched()
  })

  test("with no account left, the client gets Groq's own answer", async () => {
    const pool = setup(["groq"], [status(400, badTool)])
    const answer = await pool.ask()
    expect(answer).toMatchObject({ status: 400, asked: ["groq"] })
    expect(JSON.parse(answer.text)).toMatchObject(badTool)
    pool.untouched()
  })

  test("unless an earlier account's failure says more: a timeout can be asked again", async () => {
    const pool = setup(["gemini", "groq"], [timedOut, status(400, badTool)])
    expect(await pool.ask()).toMatchObject({ status: 504, asked: ["gemini", "groq"] })
    pool.untouched()
  })
})

describe("a 400 about the provider's own deployment of the model", () => {
  /** NVIDIA's body, whole. The function is NVIDIA's: other people's keys were refused by the same id. */
  const degraded = {
    status: 400,
    title: "Bad Request",
    detail:
      "Function id '948fe171-ce7a-4332-8bc0-5e14e90259f9': DEGRADED function cannot be invoked",
  }
  const down = status(400, degraded)

  test("the next account serves, another NVIDIA key with another model included", async () => {
    const pool = setup(["nvidia", "nvidia-2", "groq"], [down, ok])
    expect(await pool.ask()).toMatchObject({ status: 200, asked: ["nvidia", "nvidia-2"] })
    pool.untouched("nvidia")

    const both = setup(["nvidia", "nvidia-2", "groq"], [down, down, ok])
    expect(await both.ask()).toMatchObject({ status: 200, asked: ["nvidia", "nvidia-2", "groq"] })
  })

  test("is no strike and no hold: the key's other models answer, and this one may be back", async () => {
    const pool = setup(["nvidia", "groq"], Array.from({ length: 5 }, () => [down, ok]).flat())
    for (let i = 0; i < 5; i += 1)
      expect(await pool.ask()).toMatchObject({ status: 200, asked: ["nvidia", "groq"] })
    pool.untouched("nvidia")
  })

  test("with no account left, the client gets NVIDIA's own answer", async () => {
    const pool = setup(["nvidia"], [down])
    const answer = await pool.ask()
    expect(answer).toMatchObject({ status: 400, asked: ["nvidia"] })
    expect(JSON.parse(answer.text)).toEqual(degraded)
  })

  test.each([
    [
      "another refusal of the same function",
      "Function id 'x': Inference error: max_tokens is too big",
    ],
    ["a client's own words, quoted back", "Unknown role 'DEGRADED function cannot be invoked'"],
  ])("%s ends the chain at once", async (_name, detail) => {
    const pool = setup(["nvidia", "groq"], [status(400, { ...degraded, detail }), ok])
    expect(await pool.ask()).toMatchObject({ status: 400, asked: ["nvidia"] })
  })
})

describe("a Groq 400 about the request still ends the chain at once", () => {
  test.each([
    [
      "a response schema Groq refuses",
      refusal(
        undefined,
        "invalid JSON schema for response_format: 'response': `additionalProperties:false` must be set on every object",
      ),
    ],
    [
      "a malformed body",
      refusal(undefined, "'messages.0' : for 'role:user' the following must be satisfied"),
    ],
    [
      "the same words with no code: a tool or a model may be named anything",
      refusal(undefined, "model `Tool call validation failed: tool_use_failed` is not valid"),
    ],
  ])("%s", async (_name, body) => {
    const pool = setup(["groq", "nvidia"], [status(400, body), ok])
    const answer = await pool.ask()
    expect(answer).toMatchObject({ status: 400, asked: ["groq"] })
    expect(answer.text).toContain(body.error.message.slice(0, 20))
  })
})
