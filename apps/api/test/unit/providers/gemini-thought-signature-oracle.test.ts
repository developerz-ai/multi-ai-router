import { expect, test } from "bun:test"
import { signForeignToolCalls } from "../../../src/providers/drivers/gemini-thought-signature"

/**
 * The byte walk against a parse-and-check oracle on generated bodies: real steps signed, unsigned,
 * empty-, null- or object-signed, among step-shaped decoys at random depths off the path, with keys
 * spelled with escapes at random. The oracle reads the parsed body the way the walk must.
 */

const DUMMY = "skip_thought_signature_validator"
const enc = (text: string) => new TextEncoder().encode(text)
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

function random(seed: number): () => number {
  let state = seed + 0x9e3779b9
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function generate(next: () => number): Json {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T
  const signature = (): Json | undefined =>
    pick<Json | undefined>([undefined, "", null, 0, "real-sig", { x: 1 }, [], [{ a: [] }], 's"\\{'])
  const extra = (): Json | undefined => {
    const shape = pick(["none", "empty", "google", "odd", "odd-google"])
    const notObject = () => pick<Json>([null, "x", 0, false, [], [{ google: {} }]])
    if (shape === "none") return undefined
    if (shape === "odd") return notObject()
    if (shape === "odd-google") return { google: notObject(), x: 1 }
    if (shape === "empty") return {}
    const sig = signature()
    return { google: sig === undefined ? { x: 1 } : { thought_signature: sig, x: 2 } }
  }
  const call = (id: string): Json => {
    const stated = extra()
    return {
      id,
      function: { name: "f", arguments: '{"a":"}]"}' },
      ...(stated === undefined ? {} : { extra_content: stated }),
    }
  }
  const step = (depth: number): Json => ({
    role: "assistant",
    tool_calls: Array.from({ length: Math.floor(next() * 3) }, (_, n) => call(`c${depth}${n}`)),
  })
  const decoy = (depth: number): Json =>
    depth === 0 ? step(0) : pick([[decoy(depth - 1)], { nested: decoy(depth - 1) }, step(depth)])
  const messages: Json[] = [{ role: "user", content: 'say "tool_calls": [{}]' }]
  for (let n = Math.floor(next() * 5); n >= 0; n--) {
    const message = pick(["step", "step", "tool", "decoy-member", "not-object"])
    if (message === "step") {
      const stated = step(0) as { [key: string]: Json }
      if (next() < 0.3) stated.meta = decoy(Math.floor(next() * 3))
      messages.push(stated)
    } else if (message === "tool") messages.push({ role: "tool", content: 'x\\"]}' })
    else if (message === "decoy-member") messages.push({ role: "user", metadata: decoy(2) })
    else messages.push(pick<Json>([[step(0)], "assistant", 1]))
  }
  const root: { [key: string]: Json } = { model: "gemini-3.8-flash" }
  if (next() < 0.5)
    root.tools = [{ type: "function", function: { parameters: { default: decoy(2) } } }]
  root.messages = messages
  if (next() < 0.5) root.response_format = { default: decoy(1) }
  return root
}

/** What the walk must produce, read off the parsed body. */
function oracle(body: Json): Json {
  const out = structuredClone(body) as { [key: string]: Json }
  const messages = out.messages
  if (!Array.isArray(messages)) return out
  for (const message of messages) {
    if (!isObject(message) || message.role !== "assistant") continue
    const calls = message.tool_calls
    const first = Array.isArray(calls) ? calls[0] : undefined
    if (!isObject(first)) continue
    if (!isObject(first.extra_content)) first.extra_content = {}
    const extra = first.extra_content as { [key: string]: Json }
    if (!isObject(extra.google)) extra.google = {}
    const google = extra.google as { [key: string]: Json }
    const sig = google.thought_signature
    if (typeof sig === "string" && sig.length > 0) continue
    google.thought_signature = DUMMY
  }
  return out
}

const ESCAPED: Readonly<Record<string, string>> = {
  '"messages":': '"m\\u0065ssages":',
  '"role":': '"\\u0072ole":',
  '"tool_calls":': '"tool_\\u0063alls":',
  '"extra_content":': '"extra_\\u0063ontent":',
  '"google":': '"goo\\u0067le":',
  '"thought_signature":': '"thought_\\u0073ignature":',
  '"assistant"': '"assist\\u0061nt"',
}

test("agrees with a parse-and-check oracle on 300 generated bodies", () => {
  for (let seed = 0; seed < 300; seed++) {
    const next = random(seed)
    const body = generate(next)
    let text = JSON.stringify(body)
    // Every spelling is a coin flip, so some bodies carry no plain `"tool_calls"` at all.
    for (const [plain, escaped] of Object.entries(ESCAPED))
      text = text.replace(new RegExp(plain, "g"), (match) => (next() < 0.3 ? escaped : match))
    const sent = enc(text)
    const out = signForeignToolCalls(sent)
    const expected = oracle(body)
    expect(JSON.parse(dec(out))).toEqual(expected)
    if (JSON.stringify(expected) === JSON.stringify(body)) expect(out).toBe(sent)
  }
})
