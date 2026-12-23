import { expect, test } from "bun:test"
import { answer, event, fastRouter, sse, toolWire } from "./claude-fast-harness"
import { bearer, post, settle } from "./harness"

/**
 * `json_object` on a Claude subscription goes out as the router's tool under `tool_choice: auto`
 * (`providers/claude-fast/tool-choice.ts`), so the model may say a sentence before it calls it.
 */
const preamble = [
  event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  event({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "I'll deliver the answer now." },
  }),
  event({ type: "content_block_stop", index: 0 }),
].join("")

const [start, ...rest] = toolWire.replaceAll('"index":0', '"index":1').split("\n\n")
const prefaced = [`${start}\n\n${preamble}${rest[0]}`, ...rest.slice(1)].join("\n\n")

async function ask(stream: boolean): Promise<string> {
  const h = fastRouter(() => sse(prefaced))
  const body = {
    model: "claude-opus-5-5",
    stream,
    messages: [{ role: "user", content: "answer ok as JSON" }],
    response_format: { type: "json_object" },
  }
  const response = await h.app.request("/v1/chat/completions", post(JSON.stringify(body), bearer()))
  const text = await response.text()
  await settle()
  expect(h.sent[0]?.tool_choice).toEqual({ type: "auto" })
  if (!stream) return JSON.parse(text).choices[0].message.content
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content ?? "")
    .join("")
}

test("a sentence before the structured answer reaches no client, streamed or not", async () => {
  expect(await ask(false)).toBe(answer)
  expect(await ask(true)).toBe(answer)
})
