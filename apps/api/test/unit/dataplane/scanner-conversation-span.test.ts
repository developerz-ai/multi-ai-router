import { describe, expect, test } from "bun:test"
import { createRoutingScanner } from "../../../src/services/dataplane/body/scanner"

/** The bytes between the brackets of the message array: what a later turn is compared against. */
function between(text: string, chunk = text.length): string | null {
  const bytes = new TextEncoder().encode(text)
  const scanner = createRoutingScanner()
  for (let at = 0; at < bytes.length; at += chunk) scanner.push(bytes.subarray(at, at + chunk))
  const { conversationSpan: span, invalid } = scanner.finish()
  expect(invalid).toBe(false)
  return span && new TextDecoder().decode(bytes.subarray(span.start, span.end))
}

describe("the conversation span", () => {
  const messages = '{"role":"user","content":"[é]"},{"role":"tool","content":[{"messages":[1]}]} '
  const body = `{"tools":[{"input":[2]}],"messages":[${messages}],"model":"m","meta":{"messages":[3]}}`

  test("is the top-level array's content, however the body arrives", () => {
    for (const chunk of [1, 7, body.length]) expect(between(body, chunk)).toBe(messages)
  })

  test("is read for either dialect's name, and absent without an array", () => {
    expect(between('{"input":[{"role":"user","content":"x"}]}')).toBe(
      '{"role":"user","content":"x"}',
    )
    expect(between('{"messages":[]}')).toBe("")
    expect(between('{"model":"m","input":"plain"}')).toBeNull()
    expect(between('{"model":"m","input":{"messages":[1]}}')).toBeNull()
  })
})
