import { expect, test } from "bun:test"
import { z } from "zod"
import { answer, fastRouter, schema, sse, textWire, toolWire } from "./claude-fast-harness"
import { bearer, post, settle } from "./harness"

test("fast Messages relays a client tool call and streams the follow-up", async () => {
  const upstream = [toolWire, textWire]
  const h = fastRouter(() => sse(upstream.shift() ?? ""))
  const messages = [{ role: "user", content: "Call the tool and use its result." }]
  const base = {
    model: "claude-opus-5-5",
    max_tokens: 256,
    tools: [{ name: "router_structured_output", input_schema: schema }],
  }
  const send = (history: unknown[], stream: boolean) =>
    h.app.request(
      "/v1/messages",
      post(JSON.stringify({ ...base, messages: history, stream }), bearer()),
    )

  const first = await send(messages, false)
  expect(first.status).toBe(200)
  expect(h.sent[0]?.tools).toMatchObject(base.tools)
  const turn = z
    .object({ stop_reason: z.string(), content: z.tuple([z.looseObject({ id: z.string() })]) })
    .parse(await first.json())
  expect(turn.stop_reason).toBe("tool_use")
  expect(turn.content).toEqual([
    { type: "tool_use", id: "toolu_1", name: "router_structured_output", input: { ok: true } },
  ])

  const result = { type: "tool_result", tool_use_id: turn.content[0].id, content: "client result" }
  const followUp = [
    ...messages,
    { role: "assistant", content: turn.content },
    { role: "user", content: [result] },
  ]
  const second = await send(followUp, true)
  expect(second.status).toBe(200)
  const stream = await second.text()
  expect(stream).toContain(JSON.stringify(answer))
  expect(stream).toContain('"type":"message_stop"')
  expect(h.sent).toHaveLength(2)
  expect(h.sent[1]?.messages).toMatchObject(followUp)
  await settle()
  expect(h.usage.rows).toHaveLength(2)
})
