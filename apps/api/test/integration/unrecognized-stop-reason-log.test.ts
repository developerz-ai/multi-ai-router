import { expect, test } from "bun:test"
import { createLogger } from "../../src/logging/logger"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * #579: `upstream reported an unrecognized stop reason` logged the translator's value verbatim and
 * uncapped. An upstream echoing request-derived text into its finish reason put user content in
 * router logs. The upstream is a mock; only a reason this build defines is logged as it is.
 */

const MESSAGES_REQUEST = {
  model: "gpt-test",
  max_tokens: 64,
  messages: [{ role: "user", content: "hi" }],
}

function chatBody(finishReason: string): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "gpt-test",
    choices: [
      { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: finishReason },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  })
}

async function warnFor(finishReason: string) {
  const lines: Record<string, unknown>[] = []
  const logger = createLogger({
    level: "warn",
    write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
  })
  const { app } = harness({
    accounts: [account("oai", { provider: "openai-api", cipher: CRYPTOR })],
    responses: [() => chatBody(finishReason)],
    logger,
  })
  const res = await app.request("/v1/messages", post(JSON.stringify(MESSAGES_REQUEST), bearer()))
  expect(res.status).toBe(200)
  expect(await res.text()).toContain("hello")
  await settle()
  return lines.filter((line) => line.msg === "upstream reported an unrecognized stop reason")
}

test("an arbitrary finish reason never reaches the log line; its length does", async () => {
  const lines = await warnFor("patient_12345")
  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({ stopReason: "<unrecognized>", stopReasonLength: 13 })
  expect(JSON.stringify(lines)).not.toContain("patient")
})

test("a reason this build defines, in the wrong dialect, is still logged as it is", async () => {
  const lines = await warnFor("end_turn")
  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({ stopReason: "end_turn" })
  expect(lines[0]).not.toHaveProperty("stopReasonLength")
})
