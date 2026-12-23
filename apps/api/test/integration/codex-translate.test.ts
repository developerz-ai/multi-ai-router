import { describe, expect, test } from "bun:test"
import { account, slowStream } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * A ChatGPT (Codex) account reached across dialects. The Codex backend refuses a non-streaming
 * request, one with no `instructions`, and `max_output_tokens` / `temperature` / `top_p` — so the
 * driver declares those rules, the translator applies them, and a client that did not ask to
 * stream gets the forced stream folded back into one body. The upstream is a mock; nothing here
 * reaches chatgpt.com.
 */

const ACCOUNT_ID = "acct-codex-123"
const ACCESS_TOKEN = `eyJhbGciOiJub25lIn0.${Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT_ID } }),
).toString("base64url")}.sig`

function codexAccount(id = "codex") {
  return {
    ...account(id, { provider: "openai-oauth", cipher: CRYPTOR, billing: "subscription" }),
    authMaterial: CRYPTOR.encrypt(JSON.stringify({ accessToken: ACCESS_TOKEN })),
  }
}

function frame(type: string, fields: object): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}

const ITEM = {
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "hello there", annotations: [] }],
}

/** What the Codex backend streams: deltas, the finished item, and a terminal snapshot without it. */
function codexStream(): Response {
  const body = [
    frame("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
    frame("response.output_item.added", {
      output_index: 0,
      item: { ...ITEM, status: "in_progress", content: [] },
    }),
    frame("response.content_part.added", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    }),
    frame("response.output_text.delta", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "hello there",
    }),
    frame("response.output_text.done", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      text: "hello there",
    }),
    frame("response.content_part.done", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: ITEM.content[0],
    }),
    frame("response.output_item.done", { output_index: 0, item: ITEM }),
    frame("response.completed", {
      response: {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: "gpt-5.5",
        output: [],
        usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
      },
    }),
  ].join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function sentBody(upstream: {
  calls: readonly { body: string | null }[]
}): Record<string, unknown> {
  return JSON.parse(upstream.calls[0]?.body ?? "{}") as Record<string, unknown>
}

function expectCodexShape(sent: Record<string, unknown>): void {
  expect(sent.stream).toBe(true)
  expect(typeof sent.instructions).toBe("string")
  expect(sent.store).toBe(false)
  expect("max_output_tokens" in sent).toBe(false)
  expect("temperature" in sent).toBe(false)
  expect("top_p" in sent).toBe(false)
  expect(sent.model).toBe("gpt-5.5")
}

const ANTHROPIC = {
  model: "gpt-5.5",
  max_tokens: 256,
  temperature: 0.2,
  system: "be terse",
  messages: [{ role: "user", content: "hi" }],
}

describe("anthropic ingress against a Codex account", () => {
  test("non-stream: forced upstream stream, one Anthropic JSON message back, tokens recorded", async () => {
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [codexStream],
    })
    const res = await app.request("/v1/messages", post(JSON.stringify(ANTHROPIC), bearer()))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
    const body = (await res.json()) as Record<string, unknown>
    expect(body.type).toBe("message")
    expect(body.role).toBe("assistant")
    expect(body.content).toEqual([{ type: "text", text: "hello there" }])

    expect(upstream.calls).toHaveLength(1)
    expect(upstream.calls[0]?.url).toBe("https://upstream.test/responses")
    const sent = sentBody(upstream)
    expectCodexShape(sent)
    expect(sent.instructions).toBe("be terse")
    expect(upstream.calls[0]?.headers.get("chatgpt-account-id")).toBe(ACCOUNT_ID)
    expect(upstream.calls[0]?.headers.get("originator")).toBe("codex_cli_rs")

    await settle()
    expect(usage.rows).toHaveLength(1)
    expect(usage.rows[0]).toMatchObject({
      outcome: "success",
      egressMode: "translate",
      tokensIn: 11,
      tokensOut: 7,
    })
  })

  test("the answer names every parameter the Codex surface ignored, in the caller's own words", async () => {
    // Plan 101 slice 09, R4: Codex refuses an output ceiling, so `max_tokens` cannot travel. It
    // was removed silently; the answer now says so, so a caller relying on it can tell.
    const { app } = harness({ accounts: [codexAccount()], responses: [codexStream] })
    const res = await app.request("/v1/messages", post(JSON.stringify(ANTHROPIC), bearer()))
    expect(res.status).toBe(200)
    expect(res.headers.get("x-router-dropped-params")).toBe("max_tokens, temperature")
    await res.text()

    const streamed = harness({ accounts: [codexAccount()], responses: [codexStream] })
    const stream = await streamed.app.request(
      "/v1/messages",
      post(JSON.stringify({ ...ANTHROPIC, temperature: undefined, stream: true }), bearer()),
    )
    expect(stream.headers.get("x-router-dropped-params")).toBe("max_tokens")
    await stream.text()
  })

  test("stream: the client asked to stream and gets Anthropic SSE, event by event", async () => {
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [codexStream],
    })
    const res = await app.request(
      "/v1/messages",
      post(JSON.stringify({ ...ANTHROPIC, system: undefined, stream: true }), bearer()),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const text = await res.text()
    expect(text).toContain("event: message_start")
    expect(text).toContain("hello there")
    expect(text).toContain("event: message_stop")

    const sent = sentBody(upstream)
    expectCodexShape(sent)
    expect(sent.instructions).toBe("")

    await settle()
    expect(usage.rows[0]).toMatchObject({ outcome: "success", tokensIn: 11, tokensOut: 7 })
  })

  test("stream: bytes reach the client before the upstream has finished", async () => {
    const slow = slowStream([
      frame("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }) +
        frame("response.output_item.added", {
          output_index: 0,
          item: { ...ITEM, status: "in_progress", content: [] },
        }) +
        frame("response.output_text.delta", {
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "early",
        }),
      frame("response.completed", {
        response: { id: "resp_1", status: "completed", output: [ITEM] },
      }),
    ])
    const { app } = harness({ accounts: [codexAccount()], responses: [() => slow.response] })
    // The head waits for the first upstream byte (`success-wall.ts`).
    slow.release(0)
    const res = await app.request(
      "/v1/messages",
      post(JSON.stringify({ ...ANTHROPIC, stream: true }), bearer()),
    )
    if (res.body === null) throw new Error("missing body")
    const reader = res.body.getReader()
    let seen = ""
    while (!seen.includes("early")) {
      const { value, done } = await reader.read()
      if (done) throw new Error("stream ended before the first delta was forwarded")
      seen += new TextDecoder().decode(value)
    }
    // The terminal event has not been released: the delta was forwarded, not collected.
    slow.release(1)
    slow.finish()
    while (!(await reader.read()).done) {}
  })

  test("a forced stream that never finishes fails honestly and is not retried", async () => {
    const truncated = () =>
      new Response(
        frame("response.created", { response: { id: "r" } }) +
          frame("response.output_text.delta", { item_id: "i", output_index: 0, delta: "half" }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [truncated, truncated],
    })
    const res = await app.request("/v1/messages", post(JSON.stringify(ANTHROPIC), bearer()))
    // Read whole before converting, so the status is held: a typed 502, not a cut 200 (06.4).
    expect(res.status).toBe(502)
    expect(await res.json()).toMatchObject({
      type: "error",
      error: { router: { retryable: false, signal: "translation_protocol_error" } },
    })
    await settle()
    expect(upstream.calls).toHaveLength(1)
    expect(usage.rows[0]).toMatchObject({
      errorClass: "translation_protocol_error",
      responseStatus: 502,
    })
  })

  test("a forced stream that ends before any answer began is asked of the next account", async () => {
    const opened = () =>
      new Response(frame("response.created", { response: { id: "r" } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    const { app, upstream, usage } = harness({
      accounts: [codexAccount("a"), codexAccount("b")],
      responses: [opened, codexStream],
    })
    const res = await app.request("/v1/messages", post(JSON.stringify(ANTHROPIC), bearer()))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ type: "message", role: "assistant" })
    await settle()
    expect(upstream.calls).toHaveLength(2)
    expect(usage.rows[0]).toMatchObject({ errorClass: "upstream_incomplete" })
  })
})

describe("chat completions ingress against a Codex account", () => {
  test("non-stream: forced upstream stream, one chat.completion back, tokens recorded", async () => {
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [codexStream],
    })
    const res = await app.request(
      "/v1/chat/completions",
      post(
        JSON.stringify({
          model: "gpt-5.5",
          max_completion_tokens: 128,
          temperature: 0.4,
          top_p: 0.9,
          messages: [{ role: "user", content: "hi" }],
        }),
        bearer(),
      ),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
    const body = (await res.json()) as {
      object: string
      choices: { message: { content: string } }[]
    }
    expect(body.object).toBe("chat.completion")
    expect(body.choices[0]?.message.content).toBe("hello there")

    // Named as the caller sent it, never as the Responses field it would have become.
    expect(res.headers.get("x-router-dropped-params")).toBe(
      "max_completion_tokens, temperature, top_p",
    )
    const sent = sentBody(upstream)
    expectCodexShape(sent)
    expect(sent.instructions).toBe("")

    await settle()
    expect(usage.rows[0]).toMatchObject({ outcome: "success", tokensIn: 11, tokensOut: 7 })
  })
})

/**
 * Production, 2026-10-11: the Codex backend compiles the JSON-Schema `pattern` and refuses a
 * lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`) with `400`. The router strips it on the translated
 * egress path, so a client carrying a pattern it cannot compile still reaches a `200`.
 */
const TOOL_WITH_LOOKAROUND = {
  name: "auth",
  description: "Auth helper",
  input_schema: {
    type: "object",
    properties: {
      login: {
        type: "string",
        // Lookaround — the backend refuses this; the field is reported and stripped.
        pattern: "(?=.*[A-Z]).{6,}",
      },
      email: {
        type: "string",
        // No lookaround — kept verbatim.
        pattern: "^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$",
      },
    },
    required: ["login"],
  },
}

/** Same tool in openai-chat shape (`type: "function"` wrapper). */
const TOOL_WITH_LOOKAROUND_CHAT = {
  type: "function" as const,
  function: {
    name: "auth",
    description: "Auth helper",
    parameters: TOOL_WITH_LOOKAROUND.input_schema,
  },
}

describe("a tool schema carrying a regex lookaround", () => {
  test("anthropic ingress: the lookaround is stripped before the body reaches Codex; the call returns 200", async () => {
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [codexStream],
    })
    const res = await app.request(
      "/v1/messages",
      post(
        JSON.stringify({
          model: "gpt-5.5",
          max_tokens: 256,
          messages: [{ role: "user", content: "log in" }],
          tools: [TOOL_WITH_LOOKAROUND],
        }),
        bearer(),
      ),
    )
    expect(res.status).toBe(200)

    expect(upstream.calls).toHaveLength(1)
    const sent = sentBody(upstream)
    const tools = sent.tools as ReadonlyArray<{
      parameters?: { properties?: Record<string, { pattern?: string }> }
    }>
    expect(tools).toHaveLength(1)
    // Lookaround stripped.
    expect(tools[0]?.parameters?.properties?.login?.pattern).toBeUndefined()
    // Non-lookaround pattern kept.
    expect(tools[0]?.parameters?.properties?.email?.pattern).toBe(
      "^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$",
    )
    // The pattern value never reaches upstream — it is dropped, not forwarded.
    expect(JSON.stringify(sent)).not.toContain("(?=.*[A-Z]")

    await settle()
    expect(usage.rows).toHaveLength(1)
    expect(usage.rows[0]).toMatchObject({ outcome: "success", egressMode: "translate" })
  })

  test("chat ingress: the lookaround is stripped before the body reaches Codex; the call returns 200", async () => {
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [codexStream],
    })
    const res = await app.request(
      "/v1/chat/completions",
      post(
        JSON.stringify({
          model: "gpt-5.5",
          max_completion_tokens: 128,
          messages: [{ role: "user", content: "log in" }],
          tools: [TOOL_WITH_LOOKAROUND_CHAT],
        }),
        bearer(),
      ),
    )
    expect(res.status).toBe(200)

    expect(upstream.calls).toHaveLength(1)
    const sent = sentBody(upstream)
    const tools = sent.tools as ReadonlyArray<{
      parameters?: { properties?: Record<string, { pattern?: string }> }
    }>
    expect(tools[0]?.parameters?.properties?.login?.pattern).toBeUndefined()
    expect(tools[0]?.parameters?.properties?.email?.pattern).toBe(
      "^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$",
    )
    expect(JSON.stringify(sent)).not.toContain("(?=.*[A-Z]")

    await settle()
    expect(usage.rows).toHaveLength(1)
  })
})

describe("a same-dialect /v1/responses request carrying a lookaround tool schema", () => {
  test("is relayed byte-identical: the strip applies only to bodies the router translates", async () => {
    const { app, upstream, usage } = harness({
      accounts: [codexAccount()],
      responses: [codexStream],
    })
    const sentText = JSON.stringify({
      model: "gpt-5.5",
      stream: true,
      store: false,
      instructions: "",
      input: [{ role: "user", content: [{ type: "input_text", text: "log in" }] }],
      tools: [
        {
          type: "function",
          name: "auth",
          parameters: {
            type: "object",
            properties: { login: { type: "string", pattern: "^(?!-)[a-z]+$" } },
          },
        },
      ],
    })
    const res = await app.request("/v1/responses", post(sentText, bearer()))
    expect(res.status).toBe(200)
    // Nothing was dropped from a relayed body, so nothing is named.
    expect(res.headers.get("x-router-dropped-params")).toBeNull()
    // A same-dialect stream is relayed as it arrives; read it to completion before inspecting.
    expect(await res.text()).toContain("response.completed")
    expect(upstream.calls).toHaveLength(1)
    expect(upstream.calls[0]?.body).toBe(sentText)

    await settle()
    expect(usage.rows).toHaveLength(1)
    expect(usage.rows[0]).toMatchObject({ egressMode: "passthrough" })
  })
})
