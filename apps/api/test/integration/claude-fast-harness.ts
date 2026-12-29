import { createLogger } from "../../src/logging/logger"
import { createFastInvoker } from "../../src/providers/claude-fast/invoker"
import { createSdkConcurrency } from "../../src/providers/claude-sdk/concurrency"
import { subscriptionAccount } from "../unit/dataplane/fixtures"
import { harness } from "./harness"

export const TOKEN = "fast-selected-account-token"

export function fastRouter(
  upstream: () => Response,
  accountIds: readonly string[] = ["sub"],
  options: { readonly fastOnly?: boolean; readonly expiresInMs?: number } = {},
) {
  const sent: Record<string, unknown>[] = []
  const lines: Record<string, unknown>[] = []
  const invokeSdk = createFastInvoker({
    concurrency: createSdkConcurrency({ global: 2, perAccount: 2 }),
    errorMaxBytes: 4096,
    credential: async () => ({
      accessToken: TOKEN,
      expiresAt: Date.now() + (options.expiresInMs ?? 3_600_000),
      deviceId: "a".repeat(64),
      accountUuid: "11111111-1111-4111-8111-111111111111",
    }),
    resolveModel: (_, model) => model,
    ...(options.fastOnly === true
      ? {}
      : { sdk: async () => new Response("unexpected SDK fallback", { status: 500 }) }),
    fetch: async (request) => {
      sent.push(JSON.parse(await request.text()))
      return upstream()
    },
  })
  const { app, usage, health } = harness({
    accounts: accountIds.map((id) => subscriptionAccount(id)),
    responses: [],
    maxAttempts: accountIds.length,
    invokeSdk,
    logger: createLogger({
      level: "warn",
      write: (line) => {
        lines.push(JSON.parse(line))
      },
    }),
  })
  return { app, usage, health, sent, lines }
}

export const sse = (body: string) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } })

export const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`
export const answer = '{"ok":true}'
export const textWire = [
  event({
    type: "message_start",
    message: {
      id: "msg_json",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      usage: { input_tokens: 3 },
    },
  }),
  event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }),
  event({ type: "content_block_stop", index: 0 }),
  event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
  event({ type: "message_stop" }),
].join("")
export const schema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
}

export const toolWire = [
  event({
    type: "message_start",
    message: {
      id: "msg_tool",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      usage: { input_tokens: 3 },
    },
  }),
  event({
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_1", name: "router_structured_output", input: {} },
  }),
  event({
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: answer },
  }),
  event({ type: "content_block_stop", index: 0 }),
  event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } }),
  event({ type: "message_stop" }),
].join("")
