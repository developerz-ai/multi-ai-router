import { describe, expect, test } from "bun:test"
import { createTranslatedRequestBody } from "../../../src/services/dataplane"
import { readRequestBody } from "../../../src/services/dataplane/body/read"
import {
  createTranslationMemory,
  type TranslatedTurn,
  type TranslationMemory,
} from "../../../src/services/dataplane/translation-memory"
import { translationPair } from "../../../src/services/translate"
import { DEFAULT_RESPONSES_EGRESS } from "../../../src/services/translate/shared/responses-egress"

/**
 * A turn that carries on from the one before it sends the same bytes as one translated whole: the
 * memory is a shortcut, never a different answer.
 */

const CONTEXT = { created: 1, model: "m", fallbackId: "req" }
const CODEX = { ...DEFAULT_RESPONSES_EGRESS, requireStream: true, requireInstructions: true }
const PAIR =
  translationPair("openai-chat", "openai-responses") ?? expect.unreachable("no such pair")

const call = (id: string, text: string) => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name: "run", arguments: text } }],
})
/** Every message shape the pair translates, the ones that depend on an earlier message included. */
const CONVERSATION: readonly unknown[] = [
  { role: "system", content: 'You are\n"careful".' },
  { role: "developer", content: [{ type: "text", text: "Second prompt" }] },
  { role: "user", content: "naïve 🚀 \u2028 question" },
  call("a", '{"id":1234567890123456789}'),
  { role: "tool", tool_call_id: "a", content: "x".repeat(300) },
  { role: "system", content: "a late note stays where it stands" },
  { role: "user", content: "" },
  { role: "assistant", content: "answer }],[{" },
  {
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ],
  },
  call("b", "{}"),
  { role: "tool", tool_call_id: "b", content: [{ type: "text", text: "done" }] },
  { role: "tool", tool_call_id: "a", content: "an answer to a call of an earlier turn" },
]

const chat = (messages: readonly unknown[], indent?: number) =>
  JSON.stringify(
    {
      messages,
      model: "m",
      stream: true,
      stream_options: { include_usage: true },
      // Reads like the field the splice writes, so a splice by text search would cut here.
      tools: [{ type: "function", function: { name: "run", parameters: { input: [], id: 1 } } }],
      prompt_cache_key: "caller",
    },
    null,
    indent,
  )

const newMemory = (maxBytes = 1_000_000, idleMs = 1_000, now = () => 0) =>
  createTranslationMemory({ maxBytes, idleMs }, now)

async function send(text: string, memory?: TranslationMemory, model = "gpt-6.2-sol") {
  const body = await readRequestBody(new Request("http://x", { method: "POST", body: text }))
  const span = body.fields.conversationSpan
  if (span === null) throw new Error("no conversation in the test body")
  const translated = createTranslatedRequestBody(
    body.bytes,
    CONTEXT,
    undefined,
    memory && { memory, key: "conversation", span },
  )
  const bytes = translated.bodyFor(PAIR, model, "max_tokens", undefined, CODEX, { fallback: "s" })
  return { sent: new TextDecoder().decode(bytes), translated }
}

/** What is kept, with the translated items replaced: they show in a body only when it carried on. */
function marked(memory: TranslationMemory): TranslationMemory {
  const items = new TextEncoder().encode('{"type":"kept"}')
  return {
    recall(key) {
      const turn = memory.recall(key)
      return turn === undefined ? undefined : { ...turn, items }
    },
    remember: memory.remember,
  }
}

describe("a conversation's next turn", () => {
  for (const [name, model] of [
    ["instructions stay a field", "gpt-5.1"],
    ["instructions lead the input", "gpt-6.2-sol"],
  ] as const) {
    test(`is byte for byte the whole translation, at every length (${name})`, async () => {
      for (const indent of [undefined, 2]) {
        const memory = newMemory()
        for (let length = 1; length <= CONVERSATION.length; length++) {
          const text = chat(CONVERSATION.slice(0, length), indent)
          const [carried, whole] = [
            await send(text, memory, model),
            await send(text, undefined, model),
          ]
          expect(carried.sent).toBe(whole.sent)
        }
      }
    })
  }

  test("translates only the messages after the ones already done", async () => {
    const memory = newMemory()
    await send(chat(CONVERSATION.slice(0, 5)), memory)
    // The last message answers a call the first turn made.
    const { sent } = await send(chat(CONVERSATION), marked(memory))
    const types = JSON.parse(sent).input.map((item: { type: string }) => item.type)
    const [message, output] = ["message", "function_call_output"]
    expect(types.slice(0, 2)).toEqual([message, "kept"])
    expect(types.slice(2)).toEqual([message, message, message, "function_call", output, output])
  })

  test("reads the fields beside the messages from the turn itself", async () => {
    const memory = newMemory()
    await send(chat(CONVERSATION.slice(0, 5)), memory)
    const { translated } = await send(chat(CONVERSATION.slice(0, 8)), marked(memory))
    expect(translated.includeUsage()).toBe(true)
    expect(translated.clientStreams()).toBe(true)
    expect(translated.promptCacheKey()).toBe("caller")
  })

  test("is translated whole when the history was edited, shortened or sent again", async () => {
    const same = CONVERSATION.slice(0, 5)
    const first = CONVERSATION.with(2, { role: "user", content: "another question" })
    // As long as what it replaces: only its bytes tell.
    const last = CONVERSATION.with(4, { role: "tool", tool_call_id: "a", content: "y".repeat(300) })
    for (const messages of [first, last, CONVERSATION.slice(0, 3), same]) {
      for (const indent of [undefined, 2]) {
        const memory = newMemory()
        await send(chat(same, indent), memory)
        const text = chat(messages, indent)
        expect((await send(text, marked(memory))).sent).toBe((await send(text)).sent)
      }
    }
  })

  test("is refused by the field's place in the transcript the client sent", async () => {
    const memory = newMemory()
    await send(chat(CONVERSATION.slice(0, 5)), memory)
    const orphan = { role: "tool", tool_call_id: "never", content: "x" }
    const malformed = { role: "user", content: 7 }
    for (const [message, place] of [
      [orphan, "messages[6].tool_call_id"],
      [malformed, "messages.6.content"],
    ] as const) {
      const text = chat([...CONVERSATION.slice(0, 6), message])
      const refusal = (sending: Promise<unknown>) =>
        sending.then(
          () => "sent",
          (error: Error) => error.message,
        )
      const carried = await refusal(send(text, memory))
      expect(carried).toContain(place)
      expect(carried).toBe(await refusal(send(text)))
    }
  })
})

describe("what is kept", () => {
  const turn = (bytes: number): TranslatedTurn => ({
    messages: new Uint8Array(bytes / 2),
    items: new Uint8Array(bytes / 2),
    conversation: { messages: 1, leading: true, instructions: [], calls: new Set() },
  })

  test("stays under its bound, the oldest conversation leaving first", () => {
    const memory = newMemory(1_000)
    for (const key of ["a", "b", "a", "c"]) memory.remember(key, turn(400))
    expect(["a", "b", "c"].filter((key) => memory.recall(key) !== undefined)).toEqual(["a", "c"])
    memory.remember("c", turn(2_000))
    expect(["a", "b", "c"].filter((key) => memory.recall(key) !== undefined)).toEqual(["a"])
  })

  test("is let go once the conversation is silent, without another request", async () => {
    let now = 0
    const memory = newMemory(1_000, 20, () => now)
    memory.remember("a", turn(100))
    expect(memory.recall("a")).toBeDefined()
    now = 20
    expect(memory.recall("a")).toBeUndefined()
    await Bun.sleep(40)
    // Back in time, so only an entry that is still held would answer.
    now = 0
    expect(memory.recall("a")).toBeUndefined()
  })
})
