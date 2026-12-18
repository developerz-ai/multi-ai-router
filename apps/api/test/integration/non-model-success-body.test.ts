import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * An upstream that answers `200` with an HTML page — a gateway's error page, a captive proxy, a
 * maintenance banner — has answered no model request. Slice 17's stream sweep (developerz.ai plan
 * 101) replayed it on all three ingress dialects, streaming and not: every one relayed the page to
 * the client as a `200` `text/html` success, recorded `success`, and never asked the healthy
 * sibling, though not a byte had reached the client. It is the wall it is: the attempt fails before
 * commit, the next account serves, and alone the client hears a typed error in its own dialect.
 */

const PAGE = "<html><body><h1>502 Bad Gateway</h1></body></html>"

const htmlPage = () =>
  new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })

const CHAT_ANSWER = JSON.stringify({
  id: "c",
  object: "chat.completion",
  created: 1,
  model: "up",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
})

const CHAT_STREAM = [
  { choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
]
  .map(
    (chunk) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...chunk })}\n\n`,
  )
  .concat("data: [DONE]\n\n")
  .join("")

const answer = (streams: boolean) => () =>
  streams
    ? new Response(CHAT_STREAM, { headers: { "content-type": "text/event-stream" } })
    : new Response(CHAT_ANSWER, { headers: { "content-type": "application/json" } })

/** Each ingress dialect, against an OpenAI Chat upstream: passthrough for one, translated for two. */
const INGRESS = [
  {
    path: "/v1/chat/completions",
    body: (stream: boolean) => ({
      model: "m",
      stream,
      messages: [{ role: "user", content: "hi" }],
    }),
  },
  {
    path: "/v1/messages",
    body: (stream: boolean) => ({
      model: "m",
      stream,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    }),
  },
  { path: "/v1/responses", body: (stream: boolean) => ({ model: "m", stream, input: "hi" }) },
] as const

const accounts = (ids: readonly string[]) =>
  ids.map((id) =>
    account(id, { provider: "openrouter", baseUrl: `https://${id}.test/api/v1`, cipher: CRYPTOR }),
  )

const pool = (ids: readonly string[]) => ({
  pools: [
    {
      id: "p",
      name: "p",
      policy: "priority-failover" as const,
      kind: "inference" as const,
      members: ids.map((accountId, priority) => ({ accountId, priority })),
    },
  ],
  scope: "pools" as const,
  poolIds: ["p"],
})

describe("an HTML page answered with 200", () => {
  for (const ingress of INGRESS) {
    for (const stream of [true, false]) {
      test(`${ingress.path} stream:${stream}: fails over before commit, one answer`, async () => {
        const ids = ["page", "ok"]
        const { app, upstream, usage, health } = harness({
          accounts: accounts(ids),
          ...pool(ids),
          responses: [htmlPage, answer(stream)],
        })

        const response = await app.request(
          ingress.path,
          post(JSON.stringify(ingress.body(stream)), bearer()),
        )
        const text = await response.text()
        await settle()

        expect(response.status).toBe(200)
        expect(response.headers.get("content-type")).not.toContain("text/html")
        expect(text).not.toContain("<html>")
        expect(text).toContain("hello")
        expect(upstream.calls.map((call) => new URL(call.url).host)).toEqual([
          "page.test",
          "ok.test",
        ])
        expect(usage.rows.map((row) => [row.accountId, row.outcome, row.httpStatus])).toEqual([
          ["page", "upstream_error", 200],
          ["ok", "success", 200],
        ])
        expect(usage.rows[0]?.errorClass).toBe("success_wall")
        for (const id of ids) expect(health.stateOf(id).inFlight).toBe(0)
      })

      test(`${ingress.path} stream:${stream}: alone, the client hears a typed error, not the page`, async () => {
        const { app, usage, health } = harness({
          accounts: accounts(["page"]),
          responses: [htmlPage],
        })

        const response = await app.request(
          ingress.path,
          post(JSON.stringify(ingress.body(stream)), bearer()),
        )
        const text = await response.text()
        await settle()

        expect(response.status).toBe(503)
        expect(response.headers.get("content-type")).toContain("application/json")
        expect(text).not.toContain("<html>")
        // The client's own error envelope: Anthropic's carries `type: "error"`, both OpenAI ones
        // a bare `error` object; each with a typed `error.type` and the wall's own sentence.
        const body = JSON.parse(text) as {
          type?: string
          error: { type: string; message: string }
        }
        if (ingress.path === "/v1/messages") expect(body.type).toBe("error")
        else expect(body.type).toBeUndefined()
        expect(body.error.type).toBeString()
        expect(body.error.message).toContain("HTML page, not a model response")
        expect(usage.rows.map((row) => row.outcome)).toEqual(["upstream_error"])
        expect(health.stateOf("page").inFlight).toBe(0)
      })
    }
  }
})

/**
 * A `200` JSON body that is not an answer in the upstream's dialect — a health envelope, a status
 * object — on a translated, non-streamed request. Slice 17's stream sweep: each translator, lenient
 * by design, folded it into a well-formed empty completion (`chat.completion` with no content, a
 * Responses object `status: "completed"` with no output) and the row read `success`: an answer
 * nobody produced. It is refused as the typed `502` an unconvertible held translation gets.
 */
describe("a JSON body that is not an answer, translated", () => {
  const notAnAnswer = () =>
    Response.json({ status: "ok", message: "service healthy" }, { status: 200 })

  for (const ingress of INGRESS.slice(1)) {
    test(`${ingress.path} <- openai-chat: a typed 502, never a fabricated completion`, async () => {
      const { app, usage, health } = harness({
        accounts: accounts(["odd"]),
        responses: [notAnAnswer],
      })

      const response = await app.request(
        ingress.path,
        post(JSON.stringify(ingress.body(false)), bearer()),
      )
      const text = await response.text()
      await settle()

      expect(response.status).toBe(502)
      expect(text).toContain("translation_protocol_error")
      expect(text).not.toContain('"completed"')
      expect(usage.rows.map((row) => [row.outcome, row.errorClass])).toEqual([
        ["router_error", "translation_protocol_error"],
      ])
      expect(health.stateOf("odd").inFlight).toBe(0)
    })
  }

  test("a real answer still translates", async () => {
    const { app } = harness({ accounts: accounts(["ok"]), responses: [answer(false)] })
    const response = await app.request(
      "/v1/messages",
      post(JSON.stringify(INGRESS[1].body(false)), bearer()),
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("hello")
  })
})
