import { describe, expect, test } from "bun:test"
import {
  createSdkConcurrency,
  createSdkInvoker,
  createSessionStore,
  type SdkInvocation,
  type SdkQueryFn,
} from "../../src/providers"
import { qualifyToolName } from "../../src/providers/claude-sdk/tools/names"
import { memorySessions, wireEvent } from "../unit/claude-sdk/fixtures"
import { subscriptionAccount } from "../unit/dataplane/fixtures"
import { bearer, harness, post, settle } from "./harness"

/**
 * An agent client's tool loop on the Agent SDK transport, driven through the **real** invoker with
 * `query()` stubbed. The stub does what the CLI does at the end of a tool turn: it dispatches the
 * call after `message_delta`, and once stopped it takes a while to exit, so the message stream
 * settles long after the client already has its answer
 * (docs/idea/11-anthropic-agent-sdk.md §4 and §7).
 */

const TOOL = {
  name: "get_weather",
  description: "look up the weather",
  input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
}
const CALL = { type: "tool_use", id: "toolu_1", name: TOOL.name, input: { city: "Oslo" } }
const OPENING = [{ role: "user", content: "weather in Oslo?" }]
const TOOL_ROUND = [
  ...OPENING,
  { role: "assistant", content: [CALL] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "4C" }] },
]

function body(messages: readonly unknown[], stream: boolean): string {
  return JSON.stringify({ model: "claude-opus-5", max_tokens: 64, stream, tools: [TOOL], messages })
}

/** Every turn asks for the tool; none of them exits until the test says so. */
function toolCallingCli() {
  let exit = (): void => {}
  const exited = new Promise<void>((resolve) => {
    exit = resolve
  })
  const runQuery: SdkQueryFn = ({ prompt, options }) => {
    void (async () => {
      for await (const _ of prompt) {
        // The invoker holds the prompt open until the turn is settled.
      }
    })()
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", session_id: "sess_tools" }
        yield wireEvent({
          type: "message_start",
          message: { id: "msg_1", type: "message", role: "assistant", content: [] },
        })
        yield wireEvent({
          type: "content_block_start",
          index: 0,
          content_block: { ...CALL, name: qualifyToolName(TOOL.name), input: {} },
        })
        yield wireEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(CALL.input) },
        })
        yield { type: "assistant", uuid: "uuid-1", parent_tool_use_id: null, message: {} }
        yield wireEvent({ type: "content_block_stop", index: 0 })
        yield wireEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } })
        await options.hooks?.PreToolUse?.[0]?.hooks[0]?.(
          {
            hook_event_name: "PreToolUse",
            tool_name: qualifyToolName(TOOL.name),
            tool_input: CALL.input,
            tool_use_id: CALL.id,
            session_id: "sess_tools",
            transcript_path: "",
            cwd: "",
          },
          CALL.id,
          { signal: new AbortController().signal },
        )
        await exited
      },
    }
  }
  return { runQuery, exit }
}

describe("a tool round on the Agent SDK transport", () => {
  test.each([
    ["streamed", true],
    ["buffered", false],
  ])("a %s tool turn binds its session before the subprocess exits", async (_name, stream) => {
    const cli = toolCallingCli()
    const real = createSdkInvoker({
      concurrency: createSdkConcurrency({ global: 4, perAccount: 4 }),
      runQuery: cli.runQuery,
      resolveCli: () => ({ ok: true, source: "env_override", path: "/offline/claude", bytes: 1 }),
    })
    const seen: SdkInvocation[] = []
    const { app } = harness({
      accounts: [subscriptionAccount("sub")],
      responses: [],
      invokeSdk: (invocation) => {
        seen.push(invocation)
        return real(invocation)
      },
      sessions: createSessionStore({ repository: memorySessions(), now: () => new Date() }),
    })
    const headers = { ...bearer(), "x-session-id": "conv-1" }

    const first = await app.request("/v1/messages", post(body(OPENING, stream), headers))
    expect(await first.text()).toContain("Oslo")
    await settle()
    const second = await app.request("/v1/messages", post(body(TOOL_ROUND, stream), headers))
    await second.text()
    await settle()
    cli.exit()

    // Fresh here means the whole history replayed as text on a cold prompt cache, every round.
    expect(seen[1]?.session).toMatchObject({ kind: "resume", sdkSessionId: "sess_tools" })
  })
})
