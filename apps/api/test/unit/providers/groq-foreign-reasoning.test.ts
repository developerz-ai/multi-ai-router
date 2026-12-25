import { describe, expect, test } from "bun:test"
import { httpDriver } from "../../../src/providers"
import { dropForeignReasoning } from "../../../src/providers/drivers/groq-foreign-reasoning"

const enc = (text: string) => new TextEncoder().encode(text)
const drop = (text: string) => new TextDecoder().decode(dropForeignReasoning(enc(text)))
const body = (...messages: readonly string[]) => `{"model":"m","messages":[${messages.join(",")}]}`

/** Every byte the edit keeps is compared, so a lost comma or a moved number fails here. */
describe("another vendor's reasoning in an assistant message", () => {
  test.each([
    [
      "between two members",
      '{"role":"assistant","reasoning_content":"r","content":"c"}',
      '{"role":"assistant","content":"c"}',
    ],
    [
      "first, before the role is known",
      '{ "reasoning_details" : [{"text":"}],\\""}] , "role":"assistant","content":"c"}',
      '{ "role":"assistant","content":"c"}',
    ],
    [
      "last, with the comma before it",
      '{"role":"assistant","content":"c" ,\n "reasoning_content":null }',
      '{"role":"assistant","content":"c" }',
    ],
    [
      "both at once, apart and as a closing pair",
      '{"reasoning_content":"a","role":"assistant","reasoning_details":[],"content":1.0,"reasoning_content":"b","reasoning_details":[1]}',
      '{"role":"assistant","content":1.0}',
    ],
    [
      "beside the field Groq documents, which stays",
      '{"role":"assistant","reasoning":"r","reasoning_details":[]}',
      '{"role":"assistant","reasoning":"r"}',
    ],
  ])("is removed %s", (_, sent, expected) => {
    expect(drop(body('{"role":"user","content":"q"}', sent, sent))).toBe(
      body('{"role":"user","content":"q"}', expected, expected),
    )
  })

  test("is the client's own text anywhere else, and comes back as the same bytes", () => {
    for (const text of [
      body('{"role":"user","content":"q"}'),
      body('{"role":"user","content":"q","reasoning_details":[]}'),
      body('{"role":"assistant","content":"say \\"reasoning_content\\""}'),
      body('{"role":"assistant","tool_calls":[{"reasoning_content":"nested"}]}'),
      '{"model":"m","reasoning_content":"r","messages":[]}',
      '["not an object","reasoning_content"]',
      '{"model":"m","messages":"reasoning_content"}',
    ]) {
      const sent = enc(text)
      expect(dropForeignReasoning(sent)).toBe(sent)
    }
  })

  test("is Groq's to refuse and nobody else's: no other driver removes it", () => {
    const sent = enc(body('{"role":"assistant","content":"c","reasoning_details":[]}'))
    expect(httpDriver("groq")?.adaptHistory?.(sent)).not.toBe(sent)
    for (const provider of ["gemini", "openrouter", "deepseek", "openai-compatible"] as const)
      expect(httpDriver(provider)?.adaptHistory?.(sent) ?? sent).toBe(sent)
  })
})
