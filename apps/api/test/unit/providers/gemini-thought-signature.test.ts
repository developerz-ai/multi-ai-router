import { describe, expect, test } from "bun:test"
import { httpDriver } from "../../../src/providers"
import { signForeignToolCalls } from "../../../src/providers/drivers/gemini-thought-signature"

const enc = (text: string) => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const DUMMY = "skip_thought_signature_validator"

const call = (id: string, extra?: unknown) => ({
  id,
  type: "function",
  function: { name: "read", arguments: '{"path":"a.ts"}' },
  ...(extra === undefined ? {} : { extra_content: extra }),
})
const body = (...assistant: readonly unknown[][]) =>
  JSON.stringify({
    model: "gemini-3.8-flash",
    messages: [
      { role: "user", content: "read it" },
      ...assistant.flatMap((calls) => [
        { role: "assistant", content: null, tool_calls: calls },
        { role: "tool", tool_call_id: "x", content: "ok" },
      ]),
    ],
  })
const signatureOf = (message: unknown, index: number): unknown =>
  (message as { tool_calls: { extra_content?: { google?: { thought_signature?: unknown } } }[] })
    .tool_calls[index]?.extra_content?.google?.thought_signature

// Prod, 2026-11-30 (v2.83.1): 16 `400 gemini:thought-signature` on `gemini-3.8-flash`. A Gemini
// `503` failed one turn over to Groq; Groq's tool call (no signature) entered the client's history,
// and every later turn was refused at Gemini and failed over again.
describe("a tool call another vendor made, bound for Gemini", () => {
  test("is signed with Google's dummy on the first call of its step", () => {
    const signed = JSON.parse(dec(signForeignToolCalls(enc(body([call("a"), call("b")])))))
    const assistant = signed.messages[1]

    expect(signatureOf(assistant, 0)).toBe(DUMMY)
    expect(signatureOf(assistant, 1)).toBeUndefined()
  })

  test("keeps every other field of an extra_content the client already sent", () => {
    const sent = enc(body([call("a", { google: { other: 1 }, vendor: true })]))
    const assistant = JSON.parse(dec(signForeignToolCalls(sent))).messages[1]

    expect(assistant.tool_calls[0].extra_content).toEqual({
      google: { other: 1, thought_signature: DUMMY },
      vendor: true,
    })
  })

  test("Gemini's own signed calls stay byte-identical beside a foreign step", () => {
    const real = { google: { thought_signature: "CiQBjz1rX+real/sig==" } }
    const sent = body([call("g1", real), call("g2")], [call("q1")])
    const out = dec(signForeignToolCalls(enc(sent)))
    const messages = JSON.parse(out).messages

    expect(signatureOf(messages[1], 0)).toBe("CiQBjz1rX+real/sig==")
    expect(signatureOf(messages[1], 1)).toBeUndefined()
    expect(signatureOf(messages[3], 0)).toBe(DUMMY)
    expect(out.startsWith(sent.slice(0, sent.indexOf('{"id":"q1"')))).toBe(true)
  })

  test("a body with only signed calls comes back as the same bytes", () => {
    const sent = enc(body([call("g1", { google: { thought_signature: "sig" } })]))
    expect(signForeignToolCalls(sent)).toBe(sent)
  })

  test("a body without tool_calls comes back as the same bytes", () => {
    for (const text of [
      '{"model":"m","messages":[{"role":"user","content":"hi"}]}',
      '{"model":"m","messages":[{"role":"user","content":"say \\"tool_calls\\""}]}',
      '{"model":"m","messages":[{"role":"assistant","content":"x","tool_calls":[]}]}',
      '["not an object","tool_calls"]',
    ]) {
      const sent = enc(text)
      expect(signForeignToolCalls(sent)).toBe(sent)
    }
  })

  test("only an assistant's calls are read, and every other byte is the client's", () => {
    const sent =
      '{ "model" : "m", "n": 1.0, "messages" : [ {"role":"user","tool_calls":[{"id":"u"}]},' +
      ' {"role":"assistant","tool_calls":[ {"id":"a"} ]} ] }'
    const out = dec(signForeignToolCalls(enc(sent)))

    expect(out).toBe(
      sent.replace(
        '{"id":"a"}',
        `{"extra_content":{"google":{"thought_signature":"${DUMMY}"}},"id":"a"}`,
      ),
    )
  })

  test("is the gemini driver's hook, and no other provider's", () => {
    expect(httpDriver("gemini")?.adaptHistory).toBe(signForeignToolCalls)
    for (const provider of ["groq", "openrouter", "openai-api"] as const)
      expect(httpDriver(provider)?.adaptHistory).not.toBe(signForeignToolCalls)
  })
})

describe("the walk reads only the steps of the root messages array", () => {
  const signedText = (text: string) => dec(signForeignToolCalls(enc(text)))
  const sig = `"thought_signature":"${DUMMY}"`

  test("an extra_content or google already there gets the signature inside it", () => {
    const tail = '"id":"a"}]}]}'
    const head = '{"messages":[{"role":"assistant","tool_calls":[{'
    expect(signedText(`${head}"extra_content":{},${tail}`)).toBe(
      `${head}"extra_content":{"google":{${sig}}},${tail}`,
    )
    expect(signedText(`${head}"extra_content":{"google":{"x":1}},${tail}`)).toBe(
      `${head}"extra_content":{"google":{${sig},"x":1}},${tail}`,
    )
    expect(signedText(`${head}"extra_content":{"google":{ }},${tail}`)).toBe(
      `${head}"extra_content":{"google":{${sig} }},${tail}`,
    )
    expect(signedText('{"messages":[{"role":"assistant","tool_calls":[{}]}]}')).toBe(
      `{"messages":[{"role":"assistant","tool_calls":[{"extra_content":{"google":{${sig}}}}]}]}`,
    )
  })

  const firstSignature = (text: string) => signatureOf(JSON.parse(signedText(text)).messages[0], 0)

  // Review of #574: a duplicate key inserted before `""` left a last-key-wins parser reading `""`.
  // Re-review of #574: a container signature was forwarded as stated, and Gemini refused it.
  test("any first signature but a non-empty string is replaced in place, and the role may follow", () => {
    for (const value of ['""', "null", "0", "false", "[]", "{}", '[{"a":[]}]', '{"x":{"y":"]"}}']) {
      const text = `{"messages":[{"tool_calls":[{"extra_content":{"google":{"thought_signature":${value}}}}],"role":"assistant"}]}`
      expect(firstSignature(text)).toBe(DUMMY)
      expect(signedText(text)).toBe(text.replace(`:${value}}`, `:"${DUMMY}"}`))
    }
  })

  // Review of #574: Google validates the first call of a step, whatever the later ones carry.
  test("an unsigned first call is signed beside a signed later one, which is left alone", () => {
    const text = body([call("q1"), call("g2", { google: { thought_signature: "real" } })])
    const message = JSON.parse(signedText(text)).messages[1]
    expect(signatureOf(message, 0)).toBe(DUMMY)
    expect(signatureOf(message, 1)).toBe("real")
  })

  // Re-review of #574 (a): a step-shaped object in a message's metadata is not a step.
  test("a step-shaped object inside a message's own members is the client's", () => {
    const decoy = '{"role":"assistant","tool_calls":[{"id":"d"}]}'
    const text = `{"messages":[{"role":"user","content":"hi","metadata":{"history":[${decoy}]}},{"role":"assistant","tool_calls":[{"id":"a"}]}]}`
    expect(signedText(text)).toBe(
      text.replace('{"id":"a"}', `{"extra_content":{"google":{${sig}}},"id":"a"}`),
    )
  })

  // Re-review of #574 (b): only the message's own `tool_calls` is read, not one nested in it.
  test("an assistant message's nested step-shaped member is never rewritten", () => {
    const text =
      '{"messages":[{"role":"assistant","meta":[{"role":"assistant","tool_calls":[{"id":"d"}]}],"tool_calls":[{"id":"a"}]}]}'
    const out = signedText(text)
    expect(out).toBe(text.replace('{"id":"a"}', `{"extra_content":{"google":{${sig}}},"id":"a"}`))
    expect(JSON.parse(out).messages[0].meta[0].tool_calls[0]).toEqual({ id: "d" })
  })

  // Re-review of #574 (c): an escaped key is the key it decodes to, so its value is replaced. The
  // keys are real escapes on the wire (`\\u` in the source), so no plain `"tool_calls"` is in the body.
  test("escaped key spellings are read as the keys they decode to", () => {
    const text =
      '{"m\\u0065ssages":[{"\\u0072ole":"assist\\u0061nt","tool_\\u0063alls":[{"extra_\\u0063ontent":{"goo\\u0067le":{"thought_\\u0073ignature":""}}}]}]}'
    expect(text).not.toContain('"tool_calls"')
    expect(JSON.parse(text).messages[0].tool_calls).toHaveLength(1)
    expect(signedText(text)).toBe(text.replace(':""}', `:"${DUMMY}"}`))
    expect(firstSignature(text)).toBe(DUMMY)
  })

  test("a replay whose only tool_calls key is escaped is still signed", () => {
    const text = '{"messages":[{"role":"assistant","tool_\\u0063alls":[{"id":"a"}]}]}'
    expect(text).not.toContain('"tool_calls"')
    expect(firstSignature(text)).toBe(DUMMY)
  })

  test("a body with neither a plain tool_calls nor a \\u escape comes back as the same bytes", () => {
    const sent = enc('{"messages":[{"role":"assistant","tool_calls_x":[{"id":"a"}],"c":"\\n"}]}')
    expect(signForeignToolCalls(sent)).toBe(sent)
  })

  // Review of #574: a tool parameter's JSON Schema default shaped like a step was rewritten.
  test("a step-shaped object outside the root messages array is the client's, wherever it sits", () => {
    const step = '{"role":"assistant","tool_calls":[{"id":"d"}]}'
    const tool = `{"type":"function","function":{"name":"replay","parameters":{"type":"object","properties":{"history":{"type":"array","default":[${step}],"examples":[[${step}]]}}}}}`
    const messages =
      '[{"role":"user","content":"hi"},{"role":"assistant","tool_calls":[{"id":"a"}]}]'
    for (const text of [
      `{"tools":[${tool}],"messages":${messages}}`,
      `{"messages":${messages},"tools":[${tool}],"response_format":{"default":${step}},"n":1}`,
      `{"model":"m","messages":${messages},"stream":false,"tools":[${tool}]}`,
    ]) {
      const out = signedText(text)
      expect(out).toBe(text.replace('{"id":"a"}', `{"extra_content":{"google":{${sig}}},"id":"a"}`))
    }
    const noStep = `{"messages":[{"role":"user","content":"hi"}],"tools":[${tool}]}`
    expect(signForeignToolCalls(enc(noStep))).toEqual(enc(noStep))
  })

  test("the step is found back across its own strings, brackets and escapes in them", () => {
    const text =
      '{"messages":[{"role":"assistant","content":"x\\\\","reasoning":"}]\\"{[","tool_calls":[{"id":"a"}]}]}'
    expect(JSON.parse(text).messages[0].reasoning).toBe('}]"{[')
    expect(signedText(text)).toBe(
      text.replace('{"id":"a"}', `{"extra_content":{"google":{${sig}}},"id":"a"}`),
    )
  })

  test("a look-alike nested inside a step is skipped and the step itself still signed", () => {
    const text =
      '{"messages":[{"role":"assistant","meta":{"tool_calls":[{}]},"tool_calls":[{"id":"a"}]}]}'
    expect(signedText(text)).toBe(
      text.replace('{"id":"a"}', `{"extra_content":{"google":{${sig}}},"id":"a"}`),
    )
  })

  // Re-review of #574: `extra_content: null` or `google: null` stayed unsigned, and Gemini refused it.
  test("an extra_content or google that is not an object is written over with one", () => {
    for (const value of ["null", '"x"', "0", "true", "[]", '[{"google":{}}]']) {
      const atExtra = `{"messages":[{"role":"assistant","tool_calls":[{"extra_content":${value},"id":"a"}]}]}`
      expect(firstSignature(atExtra)).toBe(DUMMY)
      expect(signedText(atExtra)).toBe(
        atExtra.replace(`:${value},`, `:{"google":{"thought_signature":"${DUMMY}"}},`),
      )
      const atGoogle = `{"messages":[{"role":"assistant","tool_calls":[{"extra_content":{"google":${value},"x":1}}]}]}`
      expect(firstSignature(atGoogle)).toBe(DUMMY)
      expect(signedText(atGoogle)).toBe(
        atGoogle.replace(`"google":${value},`, `"google":{"thought_signature":"${DUMMY}"},`),
      )
    }
  })

  test("look-alikes off the path, inside strings or escaped, change nothing", () => {
    for (const text of [
      '{"messages":[{"role":"assistant","content":"\\"tool_calls": [{}]"}]}',
      '{"tools":[{"type":"function","function":{"parameters":{"properties":{"tool_calls":{"type":"array"}}}}}],"messages":[]}',
      '{"tool_calls":[{}],"messages":[]}',
      '{"messages":[{"role":"assistant","meta":{"tool_calls":[{}]}}]}',
      '{"messages":[{"role":"user","tool_calls":[{}]},{"role":"assistant"","tool_calls":[{}]}]}',
    ]) {
      const sent = enc(text)
      expect(signForeignToolCalls(sent)).toBe(sent)
    }
  })
})
