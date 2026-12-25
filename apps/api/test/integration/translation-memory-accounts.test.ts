import { describe, expect, spyOn, test } from "bun:test"
import { createReasoningSealer } from "../../src/services/crypto/reasoning-seal"
import { account, apiKeyRow, jsonResponse, newRouterKey } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, KEY, post } from "./harness"

/**
 * What a conversation's last turn became is kept under the router key and the session, and under
 * nothing about the account that served it. So whichever account takes the next turn, and whoever
 * else uses the same names, the upstream must get what a whole translation would have sent.
 */

const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "chatgpt" } }
const accessToken = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
/** Refuses sampling fields, demands `instructions` and strips tool patterns; gets a cached prompt. */
const CODEX = {
  ...account("codex", {
    provider: "openai-oauth",
    baseUrl: "https://codex.test",
    billing: "subscription",
    modelAliases: { m: "gpt-5.1" },
    cipher: CRYPTOR,
  }),
  authMaterial: CRYPTOR.encrypt(JSON.stringify({ accessToken })),
}
/** Takes every field, and gets the system prompt as the first item of `input`. */
const PLATFORM = account("platform", {
  provider: "openai-api",
  baseUrl: "https://platform.test",
  dialect: "openai-responses",
  modelAliases: { m: "gpt-6.2-sol" },
  cipher: CRYPTOR,
})

const served = () => {
  const response = {
    id: "resp_1",
    object: "response",
    status: "completed",
    model: "m",
    output: [
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "ok", annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }
  const event = { type: "response.completed", response }
  return new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}
const walled = () => jsonResponse(429, { error: { message: "slow down" } }, { "retry-after": "60" })

const OPENING = "the first thing this client said"
const TURNS: readonly (readonly unknown[])[] = [
  [
    { role: "system", content: "You are careful." },
    { role: "user", content: OPENING },
  ],
  [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "a",
          type: "function",
          function: { name: "run", arguments: '{"id":12345678901234567}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "a", content: "done" },
  ],
  [
    { role: "assistant", content: "It is done." },
    { role: "developer", content: "a late note" },
    { role: "user", content: [{ type: "text", text: "and now?" }] },
  ],
  [{ role: "tool", tool_call_id: "a", content: "an answer to a call of an earlier turn" }],
  [{ role: "user", content: "thanks" }],
]
const upTo = (turn: number) => TURNS.slice(0, turn).flat()
const chat = (messages: readonly unknown[]) =>
  JSON.stringify({
    model: "m",
    stream: true,
    max_tokens: 100,
    temperature: 0.5,
    tools: [
      {
        type: "function",
        function: {
          name: "run",
          parameters: { type: "object", properties: { id: { type: "string", pattern: "(?=a)a" } } },
        },
      },
    ],
    messages,
  })

const OTHER_KEY = newRouterKey()

function router(reuse: boolean, responses: Parameters<typeof harness>[0]["responses"]) {
  const built = harness({
    accounts: [CODEX, PLATFORM],
    pools: [
      {
        id: "pool",
        name: "pool",
        policy: "priority-failover",
        kind: "inference",
        members: [
          { accountId: CODEX.id, priority: 1 },
          { accountId: PLATFORM.id, priority: 2 },
        ],
      },
    ],
    scope: "pools",
    poolIds: ["pool"],
    otherKeys: [
      apiKeyRow(OTHER_KEY, CRYPTOR, { id: "22222222-2222-4222-8222-222222222222", scope: "pools" }),
    ],
    responses,
    reasoningSealer: createReasoningSealer(Buffer.alloc(32, 7).toString("base64")),
    ...(reuse ? { translationReuse: { maxBytes: 1_000_000, idleMs: 600_000 } } : {}),
  })
  return {
    ...built,
    /** One request; answers whether it read the opening message again to translate it. */
    async ask(body: string, key = KEY): Promise<{ status: number; whole: boolean }> {
      const parse = spyOn(JSON, "parse")
      try {
        const response = await built.app.request(
          "/v1/chat/completions",
          post(body, { ...bearer(key), "x-session-id": "one-conversation" }),
        )
        await response.text()
        const whole = parse.mock.calls.some(([text]) => String(text).includes(OPENING))
        return { status: response.status, whole }
      } finally {
        parse.mockRestore()
      }
    },
    sent: () => built.upstream.calls.map(({ url, body }) => ({ host: new URL(url).host, body })),
  }
}

describe("a conversation that changes accounts", () => {
  test("sends each account what a whole translation would have", async () => {
    // Codex; Codex refuses and the platform takes over; the platform alone; Codex is back, twice.
    const script = [served, walled, served, served, served, served]
    const run = async (reuse: boolean) => {
      const { ask, sent, health } = router(reuse, script)
      const whole: boolean[] = []
      for (let turn = 1; turn <= TURNS.length; turn++) {
        // What the router's recovery probe reports once the account answers again.
        if (turn === 4) health.recordSuccess(CODEX.id)
        const answer = await ask(chat(upTo(turn)))
        expect(answer.status).toBe(200)
        whole.push(answer.whole)
      }
      return { sent: sent(), whole }
    }
    const [carried, fresh] = [await run(true), await run(false)]

    const [codex, platform] = ["codex.test", "platform.test"]
    expect(fresh.sent.map(({ host }) => host)).toEqual([
      ...[codex, codex, platform],
      ...[platform, codex, codex],
    ])
    expect(carried.sent).toEqual(fresh.sent)
    // Not vacuous: from the third turn on nobody reads the opening again, and the fourth goes to
    // Codex with items made for the platform. The second reads it for the account it moved to.
    expect(fresh.whole).toEqual([true, true, true, true, true])
    expect(carried.whole).toEqual([true, true, false, false, false])
  })
})

describe("two clients under one session name", () => {
  test("never share a turn across router keys, and the answer is each one's own", async () => {
    const { ask, sent } = router(true, [served])
    const alone = router(false, [served])
    expect((await ask(chat(upTo(1)))).whole).toBe(true)
    // The same words from another key: translated from its own body.
    expect((await ask(chat(upTo(2)), OTHER_KEY)).whole).toBe(true)
    // The first key goes on where it was.
    expect((await ask(chat(upTo(2)))).whole).toBe(false)

    // Behind one key, another transcript under the same name gets nothing of the first. As long as
    // it to the byte, so only what is said tells them apart.
    const another = chat(upTo(3)).replace(OPENING, "x".repeat(OPENING.length))
    expect((await ask(another)).status).toBe(200)
    await alone.ask(another)
    const theirs = sent().slice(3)
    expect(theirs).toEqual(alone.sent())
    expect(JSON.stringify(theirs)).not.toContain(OPENING)
  })

  // Read by the scan and by the parser, such a body holds two different conversations.
  test("a body with two message arrays is refused before anything is kept", async () => {
    const { ask, sent } = router(true, [served])
    const one = JSON.stringify(upTo(1))
    const two = JSON.stringify([{ role: "user", content: "other" }])
    for (const body of [
      `{"model":"m","messages":${one},"messages":${two}}`,
      `{"model":"m","messages":${one},"mess\\u0061ges":${two}}`,
      `{"model":"m","input":${two},"messages":${one}}`,
    ])
      expect((await ask(body)).status).toBe(400)
    expect(sent()).toEqual([])
  })
})
