import { describe, expect, test } from "bun:test"
import { createLogger } from "../../src/logging/logger"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * Prod v2.83.1, 7 days to 2026-12-02 (`usage_records`, openai-oauth): 130 of 130
 * `codex:stream-error:server_is_overloaded` attempts were attempt 1 with HTTP 200 to the client, and
 * no `success_wall` row had ever been written for Codex since the class shipped (2026-11-11). Codex
 * answers `response.created`, `response.in_progress`, `response.metadata`, then `error` and
 * `response.failed`; the first two each echo the request's instructions and tools. The peek counted
 * those preamble bytes against the 64 KiB a wall may take, so it committed the stream before the
 * `error` frame arrived: the overload retry never ran, and 49 `cyber_policy` refusals reached the
 * client as a 200. The upstream is a mock and nothing reaches chatgpt.com.
 */

const ACCESS_TOKEN = `eyJhbGciOiJub25lIn0.${Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-preamble" } }),
).toString("base64url")}.sig`

function codexAccount(id: string) {
  return {
    ...account(id, { provider: "openai-oauth", cipher: CRYPTOR, billing: "subscription" }),
    authMaterial: CRYPTOR.encrypt(JSON.stringify({ accessToken: ACCESS_TOKEN })),
  }
}

let sequence = 0
function frame(type: string, fields: object): string {
  sequence += 1
  return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence, ...fields })}\n\n`
}

/** What Codex echoes in each preamble frame: the instructions and tools the request sent. */
const ECHO = {
  id: "resp_1",
  object: "response",
  model: "gpt-5.6-terra",
  status: "in_progress",
  instructions: "i".repeat(40_000),
  tools: [{ type: "function", name: "shell", description: "d".repeat(20_000), parameters: {} }],
  output: [],
}

/** An SSE body handed out one frame per read, as a network delivers a slow upstream. */
function framed(frames: readonly string[]): Response {
  const encoder = new TextEncoder()
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = frames[index]
      index += 1
      if (next === undefined) controller.close()
      else controller.enqueue(encoder.encode(next))
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** 120 KB of preamble, then the in-stream wall: past the 64 KiB a wall may take on its own. */
function walled(code: string): () => Response {
  return () => {
    sequence = 0
    return framed([
      frame("response.created", { response: ECHO }),
      frame("response.in_progress", { response: ECHO }),
      frame("response.metadata", { metadata: {} }),
      frame("error", { code, message: "refused" }),
      frame("response.failed", {
        response: { ...ECHO, status: "failed", error: { code, message: "refused" } },
      }),
    ])
  }
}

function served(): Response {
  sequence = 0
  const message = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "served", annotations: [] }],
  }
  const body = [
    frame("response.created", { response: ECHO }),
    frame("response.output_item.added", {
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    }),
    frame("response.output_text.delta", {
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "served",
    }),
    frame("response.output_item.done", { output_index: 0, item: message }),
    frame("response.completed", {
      response: {
        ...ECHO,
        status: "completed",
        output: [message],
        usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
      },
    }),
  ].join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** The same answer with no `content-type` at all, as the Codex backend has sent it (prod, 2026-10-04). */
function untyped(response: Response): Response {
  response.headers.delete("content-type")
  return response
}

const CHAT = JSON.stringify({
  model: "gpt-5.6-terra",
  stream: true,
  messages: [{ role: "user", content: "hi" }],
})

describe("a Codex wall behind a preamble larger than the wall bound", () => {
  test("an overload is caught before commit and retried: the client gets the served answer", async () => {
    let calls = 0
    const lines: Record<string, unknown>[] = []
    const { app, upstream, usage } = harness({
      accounts: [codexAccount("codex")],
      responses: [() => (++calls === 1 ? walled("server_is_overloaded")() : served())],
      failover: { overloadRetries: 2, overloadRetryBaseMs: 1 },
      logger: createLogger({
        level: "debug",
        write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
      }),
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    const text = await res.text()
    await settle()

    expect(res.status).toBe(200)
    expect(text).toContain("served")
    expect(upstream.calls).toHaveLength(2)
    // An overload retry stays the same attempt number: the wall row, then the served row.
    expect(usage.rows.map((row) => row.errorClass)).toEqual(["success_wall", null])
    // The served attempt names what committed it and how much the peek read, never content.
    const commit = lines.find((line) => line.msg === "success peek committed")
    expect(commit).toMatchObject({ trigger: "event" })
    expect(typeof commit?.bytes).toBe("number")
  })

  test.each([
    ["streaming", true],
    ["non-streaming", false],
  ] as const)(
    "a wall in an untyped stream moves a %s client to the sibling",
    async (_ask, stream) => {
      const { app, upstream, usage } = harness({
        accounts: [codexAccount("a"), codexAccount("b")],
        responses: [() => untyped(walled("rate_limit_exceeded")()), () => untyped(served())],
      })
      const body = JSON.stringify({ ...JSON.parse(CHAT), stream })

      const res = await app.request("/v1/chat/completions", post(body, bearer()))
      const text = await res.text()
      await settle()

      expect(upstream.calls).toHaveLength(2)
      expect(res.status).toBe(200)
      expect(text).toContain("served")
      expect(usage.rows.map((row) => row.errorClass)).toEqual(["success_wall", null])
    },
  )

  test("a cyber_policy refusal is the client's 400, never a 200", async () => {
    const { app, upstream } = harness({
      accounts: [codexAccount("codex")],
      responses: [walled("cyber_policy")],
    })

    const res = await app.request("/v1/chat/completions", post(CHAT, bearer()))
    await res.text()
    await settle()

    expect(res.status).toBe(400)
    expect(upstream.calls).toHaveLength(1)
  })

  /**
   * The context overflow, as Claude Code meets it. Captured against the real client (2.1.346,
   * 2026-12-14, a local stand-in endpoint): an `error` event inside a stream makes it ask again
   * without streaming; a `400` there whose message begins "prompt is too long" is what it compacts
   * on, and a `500` is merely retried. So both asks must answer the typed `400`.
   */
  test.each([
    ["the stream", true],
    ["the non-streaming retry", false],
  ] as const)("a context overflow is the Anthropic client's 400 on %s", async (_ask, stream) => {
    const { app } = harness({
      accounts: [codexAccount("codex")],
      responses: [walled("context_length_exceeded")],
    })
    const body = JSON.stringify({
      model: "gpt-5.6-terra",
      max_tokens: 64,
      stream,
      messages: [{ role: "user", content: "hi" }],
    })

    const res = await app.request("/v1/messages", post(body, bearer()))
    const answer = (await res.json()) as { type: string; error: { type: string; message: string } }
    await settle()

    expect(res.status).toBe(400)
    expect(answer.type).toBe("error")
    expect(answer.error.type).toBe("invalid_request_error")
    expect(answer.error.message.startsWith("prompt is too long")).toBe(true)
  })
})
