import { describe, expect, test } from "bun:test"
import { account, jsonResponse } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * A body one account's dialect cannot state is that account's limit, not the request's: openai-chat
 * and anthropic both carry a stop sequence, openai-responses has no field for one.
 */
const MODEL = "gpt-5.5"
const ANSWER = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: MODEL,
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}
const responses = account("a-responses", {
  provider: "openai-api",
  dialect: "openai-responses",
  baseUrl: "https://responses.test",
  cipher: CRYPTOR,
})
const chat = account("b-chat", {
  provider: "openai-api",
  dialect: "openai-chat",
  baseUrl: "https://chat.test",
  cipher: CRYPTOR,
})
const chatBody = (content: string) =>
  JSON.stringify({ model: MODEL, stop: ["END"], messages: [{ role: "user", content }] })
const messagesBody = (content: string) =>
  JSON.stringify({
    model: MODEL,
    max_tokens: 10,
    stop_sequences: ["END"],
    messages: [{ role: "user", content }],
  })
/** Enough openings that the sticky hash offers each account first at least once. */
const OPENINGS = ["one", "two", "three", "four", "five", "six", "seven", "eight"]

describe("a body one account cannot state goes to the account that can", () => {
  for (const [path, body] of [
    ["/v1/chat/completions", chatBody],
    ["/v1/messages", messagesBody],
  ] as const) {
    test(path, async () => {
      const { app, upstream, usage } = harness({
        accounts: [responses, chat],
        responses: [() => jsonResponse(200, ANSWER)],
      })
      for (const opening of OPENINGS) {
        const res = await app.request(path, post(body(opening), bearer()))
        expect(res.status).toBe(200)
        await res.text()
      }
      await settle()

      expect(upstream.calls.every((call) => call.url.startsWith("https://chat.test"))).toBe(true)
      // The account that was passed over was never asked, so it owes no row on a served request.
      expect(usage.rows.map((row) => row.outcome)).toEqual(OPENINGS.map(() => "success"))
    })
  }

  test("with no account that can state it, the client hears the field and one row says so", async () => {
    const { app, upstream, usage } = harness({
      accounts: [responses],
      responses: [() => jsonResponse(200, ANSWER)],
    })
    const res = await app.request("/v1/chat/completions", post(chatBody("one"), bearer()))
    const body = (await res.json()) as { error: { code: string; message: string } }
    await settle()

    expect(res.status).toBe(400)
    expect(body.error.code).toBe("translation_failed")
    expect(body.error.message).toContain("`stop`")
    expect(upstream.calls).toHaveLength(0)
    expect(usage.rows).toHaveLength(1)
    expect(usage.rows[0]).toMatchObject({ outcome: "client_error", errorClass: "TranslationError" })
  })

  test("the account that could take it dropped the call: a retryable answer, not a 400", async () => {
    const { app, usage } = harness({
      accounts: [responses, chat],
      responses: [() => Promise.reject(new Error("connection reset"))],
      health: { failureThreshold: OPENINGS.length + 1 },
    })
    for (const opening of OPENINGS) {
      const res = await app.request("/v1/chat/completions", post(chatBody(opening), bearer()))
      expect(res.status).toBe(503)
      await res.text()
    }
    await settle()
    expect(usage.rows.some((row) => row.errorClass === "TranslationError")).toBe(false)
  })
})
