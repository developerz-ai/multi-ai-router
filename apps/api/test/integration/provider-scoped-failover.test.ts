import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post } from "./harness"

/**
 * Prod, 2026-11-23: 31 `400`s on `gemini-free-1` in 5.4 h, each ending its request as a
 * `client-error` with a second Gemini account and six accounts of other providers behind it in the
 * pool. A `400` about Gemini's own wire (a tool call another vendor's model made carries no thought
 * signature) is refused alike by every Gemini account and served as it stands by another vendor.
 *
 * The review of #504 asked for this through the data plane: the pure planner test injects the flag
 * and the refused provider, so it would pass even if an HTTP refusal never reached the planner.
 * Here the real Gemini driver classifies a real body and the chain walks a real pool. Upstream
 * mocked, in call order.
 */

const MODEL = "shared-model"
const POOL = "mixed"

const chat = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "continue" }] })

/** Gemini refusing a replayed tool call for its own wire's reasons. */
function thoughtSignatureRefusal(): Response {
  return Response.json(
    {
      error: {
        code: 400,
        message:
          "Function call is missing a thought_signature in functionCall parts. This is required for tools to work correctly.",
        status: "INVALID_ARGUMENT",
      },
    },
    { status: 400 },
  )
}

/** A `400` that is the request's own fault at any vendor. */
function plainBadRequest(): Response {
  return Response.json(
    { error: { code: 400, message: "messages: must not be empty", status: "INVALID_ARGUMENT" } },
    { status: 400 },
  )
}

function ok(): Response {
  return Response.json({
    id: "chatcmpl_1",
    object: "chat.completion",
    created: 1,
    model: "upstream",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
  })
}

const gemini = (id: string) =>
  account(id, {
    provider: "gemini",
    baseUrl: `https://${id}.gemini.test/v1beta/openai`,
    modelAliases: { [MODEL]: "gemini-3-flash" },
    cipher: CRYPTOR,
  })
const openrouter = (id: string) =>
  account(id, {
    provider: "openrouter",
    baseUrl: `https://${id}.openrouter.test/api/v1`,
    modelAliases: { [MODEL]: "google/gemini-3-flash" },
    cipher: CRYPTOR,
  })

/** One pool, walked in the order given: both Gemini accounts ahead of anything else. */
function setup(accounts: ReturnType<typeof account>[], responses: (() => Response)[]) {
  return harness({
    accounts,
    pools: [
      {
        id: POOL,
        name: POOL,
        policy: "priority-failover",
        kind: "inference",
        members: accounts.map((entry, priority) => ({ accountId: entry.id, priority })),
      },
    ],
    scope: "pools",
    poolIds: [POOL],
    responses,
    maxAttempts: 8,
  })
}

const send = (app: ReturnType<typeof harness>["app"]) =>
  app.request("/v1/chat/completions", post(chat, bearer()))

const hosts = (calls: readonly { readonly url: string }[]) =>
  calls.map((call) => new URL(call.url).host)

describe("a Gemini 400 about its own wire", () => {
  test("skips the second Gemini account and is served by another provider", async () => {
    const { app, upstream, health, usage } = setup(
      [gemini("g1"), gemini("g2"), openrouter("or")],
      [thoughtSignatureRefusal, ok],
    )

    const response = await send(app)
    expect(response.status).toBe(200)
    await response.text()

    // Two upstream calls, and the second Gemini account is not one of them.
    expect(hosts(upstream.calls)).toEqual(["g1.gemini.test", "or.openrouter.test"])

    // The account answered correctly about its wire: no strike, no cooldown, no hold, on anyone.
    for (const id of ["g1", "g2", "or"]) {
      const state = health.stateOf(id)
      expect(state.breaker.status).toBe("active")
      expect(state.breaker.consecutiveFailures).toBe(0)
      expect(state.refusedModels?.size ?? 0).toBe(0)
    }

    // One row per attempt, sharing the request: the refusal, then the answer.
    expect(usage.rows.map((row) => [row.accountId, row.httpStatus, row.outcome])).toEqual([
      ["g1", 400, "client_error"],
      ["or", 200, "success"],
    ])
    expect(new Set(usage.rows.map((row) => row.correlationId)).size).toBe(1)
  })

  test("with only Gemini accounts in scope the client hears that 400, after one attempt", async () => {
    const { app, upstream, usage } = setup(
      [gemini("g1"), gemini("g2")],
      [thoughtSignatureRefusal, ok],
    )

    const response = await send(app)
    expect(response.status).toBe(400)
    expect(await response.text()).toContain("thought_signature")
    expect(hosts(upstream.calls)).toEqual(["g1.gemini.test"])
    expect(usage.rows).toHaveLength(1)
  })

  test("the skip lasts the chain: a later provider failing does not bring Gemini back", async () => {
    const limited = () =>
      Response.json({ error: { message: "Rate limit exceeded", code: 429 } }, { status: 429 })
    const { app, upstream } = setup(
      [gemini("g1"), openrouter("or1"), gemini("g2"), openrouter("or2")],
      [thoughtSignatureRefusal, limited, ok],
    )

    const response = await send(app)
    expect(response.status).toBe(200)
    await response.text()
    expect(hosts(upstream.calls)).toEqual([
      "g1.gemini.test",
      "or1.openrouter.test",
      "or2.openrouter.test",
    ])
  })
})

test("a 400 that is the request's own fault still stops at the first account", async () => {
  const { app, upstream } = setup(
    [gemini("g1"), gemini("g2"), openrouter("or")],
    [plainBadRequest, ok],
  )

  const response = await send(app)
  expect(response.status).toBe(400)
  await response.text()
  expect(hosts(upstream.calls)).toEqual(["g1.gemini.test"])
})

/**
 * Prod, 2026-11-30 (v2.83.1): 16 `400 gemini:thought-signature` on `gemini-3.8-flash`. A Gemini `503`
 * had failed one turn over to Groq; Groq's unsigned tool call entered the client's history, and
 * every later turn was refused at Gemini and failed over again for the conversation's life. The
 * router now signs a foreign call before Gemini sees it, so Gemini serves the turn itself.
 */
describe("a foreign tool call in the history, bound for Gemini", () => {
  const realSignature = "CiQBjz1rX+real/sig=="
  const history = JSON.stringify({
    model: MODEL,
    messages: [
      { role: "user", content: "read both" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "g1",
            type: "function",
            function: { name: "read", arguments: "{}" },
            extra_content: { google: { thought_signature: realSignature } },
          },
        ],
      },
      { role: "tool", tool_call_id: "g1", content: "a" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "q1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "q1", content: "b" },
    ],
  })

  type Sent = { messages: { role: string; tool_calls?: { extra_content?: unknown }[] }[] }
  const firstCallSignatures = (body: string) =>
    (JSON.parse(body) as Sent).messages
      .filter((message) => message.role === "assistant" && message.tool_calls !== undefined)
      .map(
        (message) =>
          (message.tool_calls?.[0]?.extra_content as { google?: { thought_signature?: string } })
            ?.google?.thought_signature,
      )

  test("is signed, so Gemini serves on the first attempt with no failure recorded", async () => {
    let calls: readonly { readonly body: string }[] = []
    // Google's rule: the first function call of each step must carry a signature.
    const strictGemini = () => {
      const sent = calls.at(-1)?.body ?? ""
      return firstCallSignatures(sent).every((signature) => typeof signature === "string")
        ? ok()
        : thoughtSignatureRefusal()
    }
    const { app, upstream, usage } = setup([gemini("g1"), openrouter("or")], [strictGemini, ok])
    calls = upstream.calls

    const response = await app.request("/v1/chat/completions", post(history, bearer()))
    expect(response.status).toBe(200)
    await response.text()

    expect(hosts(upstream.calls)).toEqual(["g1.gemini.test"])
    expect(firstCallSignatures(upstream.calls[0]?.body ?? "")).toEqual([
      realSignature,
      "skip_thought_signature_validator",
    ])
    expect(usage.rows.map((row) => [row.accountId, row.httpStatus, row.outcome])).toEqual([
      ["g1", 200, "success"],
    ])
    expect(usage.rows[0]?.errorClass ?? null).toBeNull()
  })

  test("another vendor is sent the client's bytes untouched", async () => {
    const { app, upstream } = setup([openrouter("or")], [ok])

    const response = await app.request("/v1/chat/completions", post(history, bearer()))
    expect(response.status).toBe(200)
    await response.text()
    expect(firstCallSignatures(upstream.calls[0]?.body ?? "")).toEqual([realSignature, undefined])
  })

  // The translated-path guard (/v1/messages → Gemini's openai-chat surface).
  // Review of #574: no translator writes `extra_content`, so an Anthropic client's tool turn reaches
  // Gemini unsigned on every request; the hook must run on the translated body too.
  test("an Anthropic tool turn, translated for Gemini, is signed and served on attempt 1", async () => {
    let calls: readonly { readonly body: string }[] = []
    const strictGemini = () =>
      firstCallSignatures(calls.at(-1)?.body ?? "").every((s) => typeof s === "string")
        ? ok()
        : thoughtSignatureRefusal()
    const { app, upstream, usage } = setup([gemini("g1"), openrouter("or")], [strictGemini, ok])
    calls = upstream.calls
    const anthropic = JSON.stringify({
      model: MODEL,
      max_tokens: 64,
      tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "read it" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "read", input: {} }],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a" }] },
      ],
    })

    const response = await app.request("/v1/messages", post(anthropic, bearer()))
    expect(response.status).toBe(200)
    await response.text()

    expect(hosts(upstream.calls)).toEqual(["g1.gemini.test"])
    expect(firstCallSignatures(upstream.calls[0]?.body ?? "")).toEqual([
      "skip_thought_signature_validator",
    ])
    expect(usage.rows.map((row) => [row.accountId, row.httpStatus, row.outcome])).toEqual([
      ["g1", 200, "success"],
    ])
  })
})

/**
 * Groq refuses a turn for a field another vendor's answer left in the history, `reasoning_content` as
 * well as `reasoning_details`, and each refusal is a failover for the rest of the conversation. It
 * names one refused property at a time, so removing only one uncovers the other.
 */
describe("another vendor's reasoning in the history, bound for Groq", () => {
  const REFUSED = ["reasoning_content", "reasoning_details"]
  const groq = account("groq", {
    provider: "groq",
    baseUrl: "https://groq.test/openai/v1",
    modelAliases: { [MODEL]: "openai/gpt-oss-120b" },
    cipher: CRYPTOR,
  })
  const answered = (extra: string) => `{"role":"assistant","content":"4"${extra}}`
  const history = (assistant: string) =>
    `{ "model":"${MODEL}", "messages":[{"role":"user","content":"2+2"},${assistant},{"role":"user","content":"why"}],"seed":1.0}`
  const foreign = history(
    answered(
      ',"reasoning":"add","reasoning_content":"add","reasoning_details":[{"type":"reasoning.text","text":"add"}]',
    ),
  )

  /** Groq's strict check, in its own words. */
  const strictGroq = (body: string): Response => {
    const { messages } = JSON.parse(body) as { messages: Record<string, unknown>[] }
    for (const [index, message] of messages.entries())
      for (const field of REFUSED)
        if (field in message)
          return Response.json(
            {
              error: {
                message: `'messages.${index}' : for 'role:assistant' the following must be satisfied[('messages.${index}' : property '${field}' is unsupported)]`,
                type: "invalid_request_error",
              },
            },
            { status: 400 },
          )
    return ok()
  }

  test("is removed, so Groq serves on the first attempt and every other byte is the client's", async () => {
    let calls: readonly { readonly body: string }[] = []
    const { app, upstream, usage } = setup(
      [groq, openrouter("or")],
      [() => strictGroq(calls.at(-1)?.body ?? ""), ok],
    )
    calls = upstream.calls

    const response = await app.request("/v1/chat/completions", post(foreign, bearer()))
    expect(response.status).toBe(200)
    await response.text()

    expect(hosts(upstream.calls)).toEqual(["groq.test"])
    // `reasoning` is the one field of the three Groq documents on a message, so it stays.
    expect(upstream.calls[0]?.body).toBe(
      history(answered(',"reasoning":"add"')).replace(MODEL, "openai/gpt-oss-120b"),
    )
    expect(usage.rows.map((row) => [row.accountId, row.httpStatus, row.outcome])).toEqual([
      ["groq", 200, "success"],
    ])
  })

  test("reaches another vendor as the client sent it", async () => {
    const { app, upstream } = setup([openrouter("or")], [ok])
    const response = await app.request("/v1/chat/completions", post(foreign, bearer()))
    await response.text()
    expect(upstream.calls[0]?.body).toBe(foreign.replace(MODEL, "google/gemini-3-flash"))
  })
})
