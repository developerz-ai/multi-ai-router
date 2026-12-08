import { expect, test } from "bun:test"
import { createResponseObserver } from "../../../src/services/usage"
import { createResponseSalvage } from "../../../src/services/usage/response-salvage"

/**
 * Prod v2.19.1: a Codex `response.completed` echoes instructions, tools and output (~224 KB),
 * so the event exceeded the 64 KB observation cap and its `usage` was never read — the row
 * landed as success with 0/0 tokens. Over-cap frames are now salvaged in a bounded scan.
 */

const encoder = new TextEncoder()
const CAP = 65_536
const PADDING = "x".repeat(200_000)

function feed(observer: ReturnType<typeof createResponseObserver>, text: string, step = 4096) {
  const bytes = encoder.encode(text)
  let peak = 0
  for (let at = 0; at < bytes.length; at += step) {
    observer.observe(bytes.subarray(at, at + step))
    peak = Math.max(peak, observer.retainedBytes)
  }
  return peak
}

function codexCompleted(): string {
  const response = {
    id: "resp_1",
    object: "response",
    status: "completed",
    instructions: PADDING,
    tools: [{ type: "function", name: "Read", description: "r".repeat(20_000), parameters: {} }],
    output: [
      { type: "message", content: [{ type: "output_text", text: '"usage":{"input_tokens":1}' }] },
    ],
    usage: {
      input_tokens: 1200,
      input_tokens_details: { cached_tokens: 200 },
      output_tokens: 34,
      output_tokens_details: { reasoning_tokens: 4 },
      total_tokens: 1234,
    },
    metadata: { usage: { input_tokens: 9 } },
  }
  return `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 9, response })}\n\n`
}

test("oversized Codex response.completed still yields usage and completion, bounded", () => {
  const observer = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: CAP,
    descriptor: { terminalPolicy: "require-completion" },
  })
  const created = `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { status: "in_progress" } })}\n\n`
  const peak = feed(observer, created + codexCompleted())
  expect(peak).toBeLessThanOrEqual(CAP)
  const facts = observer.finish()
  expect(facts.counts).toEqual({
    tokensIn: 1000,
    tokensOut: 34,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
    reasoningTokens: 4,
  })
  expect(facts).toMatchObject({ terminal: "completed", evidenceUnavailable: false, failure: null })
  expect(observer.retainedBytes).toBe(0)
})

test("every chunk split of an oversized event salvages the same usage", () => {
  const text = `data: ${JSON.stringify({ type: "message_delta", pad: "p".repeat(300), usage: { output_tokens: 77 } })}\n\n`
  const bytes = encoder.encode(text)
  for (let split = 0; split <= bytes.length; split++) {
    const observer = createResponseObserver({
      dialect: "anthropic",
      operation: "messages",
      contentType: "text/event-stream",
      maximumObservationBytes: 128,
    })
    observer.observe(bytes.slice(0, split))
    observer.observe(bytes.slice(split))
    expect(observer.finish().counts.tokensOut).toBe(77)
  }
})

test("oversized Anthropic message_start keeps message.usage across multiline data", () => {
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [],
    model: "claude",
    stop_reason: null,
    container: { blob: PADDING },
    usage: { input_tokens: 4321, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 },
  }
  const json = JSON.stringify({ type: "message_start", message }, null, 1)
  const data = json
    .split("\n")
    .map((part) => `data: ${part}`)
    .join("\n")
  const observer = createResponseObserver({
    dialect: "anthropic",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: CAP,
  })
  const peak = feed(
    observer,
    `event: message_start\n${data}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
    997,
  )
  expect(peak).toBeLessThanOrEqual(CAP)
  const facts = observer.finish()
  expect(facts.counts).toEqual({
    tokensIn: 4321,
    tokensOut: 12,
    cacheReadTokens: 100,
    cacheWriteTokens: 7,
  })
  expect(facts).toMatchObject({ terminal: "completed", evidenceUnavailable: false })
})

test("oversized chat chunk and oversized non-stream JSON are salvaged", () => {
  const chat = createResponseObserver({
    dialect: "openai-chat",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 1024,
  })
  feed(
    chat,
    `data: ${JSON.stringify({ choices: [{ delta: { content: PADDING } }], usage: { prompt_tokens: 50, completion_tokens: 6 } })}\n\ndata: [DONE]\n\n`,
  )
  expect(chat.finish()).toMatchObject({
    counts: { tokensIn: 50, tokensOut: 6 },
    terminal: "completed",
    evidenceUnavailable: false,
  })
  const collected = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "application/json",
    maximumObservationBytes: 1024,
  })
  const peak = feed(
    collected,
    JSON.stringify({
      object: "response",
      instructions: PADDING,
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 10, output_tokens: 3 },
    }),
  )
  expect(peak).toBeLessThanOrEqual(1024)
  expect(collected.finish()).toMatchObject({
    counts: { tokensIn: 10, tokensOut: 3 },
    terminal: "explicit_incomplete",
    incompleteReason: "max_output_tokens",
  })
})

test("salvage fails closed: truncated, non-object, trailing junk, oversized usage", () => {
  const run = (text: string, cap = 64) => {
    const scanner = createResponseSalvage(cap)
    for (const byte of encoder.encode(text)) scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(cap)
    return scanner.finish()
  }
  expect(run('{"usage":{"input_tokens":5}')).toBeNull()
  expect(run('{"usage":{"input_tokens":5},"x":"unterminated')).toBeNull()
  expect(run('"usage"')).toBeNull()
  expect(run('{"usage":{"input_tokens":5}} {"a":1}')).toBeNull()
  expect(run(`{"usage":{"input_tokens":5,"pad":"${"y".repeat(100)}"}}`)).toBeNull()
  expect(run('{"usage":{"input_tokens":5},"usage_x":1,"type":"t"}')).toEqual({
    usage: { input_tokens: 5 },
    type: "t",
  })
  // Keys nested deeper, or inside strings, never match a shallow slot.
  expect(run('{"a":{"b":{"usage":1}},"s":"\\"usage\\":2","usage":null}')).toEqual({ usage: null })
  expect(run('{"error":{"message":"long"},"type":"error"}')).toEqual({ error: {}, type: "error" })
})

test("an oversized non-JSON SSE frame stays unavailable and later frames recover", () => {
  const observer = createResponseObserver({
    dialect: "openai-chat",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 96,
  })
  feed(observer, `data: ${"x".repeat(500)}\n\ndata: {"usage":{"prompt_tokens":8}}\n\n`, 7)
  const facts = observer.finish()
  expect(facts.counts.tokensIn).toBe(8)
  expect(facts.evidenceUnavailable).toBe(true)
})

test("error evidence is optional: kept when small, dropped before it can fail the salvage (#188)", () => {
  const run = (text: string, cap = 64) => {
    const scanner = createResponseSalvage(cap)
    for (const byte of encoder.encode(text)) scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(cap)
    return scanner.finish()
  }
  // A small Codex error is kept, code and all.
  expect(run('{"type":"response.failed","response":{"error":{"code":"x"}}}', 256)).toEqual({
    type: "response.failed",
    response: { error: { code: "x" } },
  })
  // Usage first, then an error that would cross the cap: the error goes, the frame stays.
  expect(
    run(
      `{"type":"response.failed","response":{"usage":{"t":"${"u".repeat(30)}"},"error":{"m":"${"e".repeat(12)}"}}}`,
      64,
    ),
  ).toEqual({ type: "response.failed", response: { usage: { t: "u".repeat(30) } } })
  // An error first, then a required member that needs its room: the kept error is evicted.
  expect(
    run(
      `{"type":"response.failed","response":{"error":{"c":"${"e".repeat(6)}"},"usage":{"t":"${"u".repeat(28)}"}}}`,
      64,
    ),
  ).toEqual({ type: "response.failed", response: { usage: { t: "u".repeat(28) } } })
})

test("a repeated optional key releases the earlier capture's bytes (#188)", () => {
  const scanner = createResponseSalvage(64)
  const text = `{"code":"${"c".repeat(10)}","code":"${"d".repeat(10)}","usage":{"t":"${"u".repeat(20)}"}}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  // The kept bytes are the last `code` (12) and `usage` (28) only; unreleased, the first `code`
  // would still count, 52.
  expect(scanner.retainedBytes).toBe(40)
  expect(scanner.finish()).toEqual({ code: "d".repeat(10), usage: { t: "u".repeat(20) } })
})

test("a root key named like an Object built-in never throws (#207 review)", () => {
  const scanner = createResponseSalvage(1024)
  const text =
    '{"constructor":{"a":1},"__proto__":{"b":2},"toString":{"c":3},"usage":{"input_tokens":5}}'
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toEqual({ usage: { input_tokens: 5 } })
})

test("an oversized base_resp.status_code is dropped, never fails the salvage (#207 review)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"type":"response.completed","usage":{"input_tokens":5},"base_resp":{"status_code":"${"9".repeat(2048)}"}}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBeLessThanOrEqual(1024)
  expect(scanner.finish()).toEqual({ type: "response.completed", usage: { input_tokens: 5 } })
})

test("at a tiny cap, base_resp.status_code gives way rather than failing the salvage (#207 round 3)", () => {
  for (let cap = 36; cap <= 60; cap++) {
    const scanner = createResponseSalvage(cap)
    const text = `{"usage":{"input_tokens":5,"output_tokens":3},"pad":"${"x".repeat(200)}","base_resp":{"status_code":1008}}`
    for (const byte of encoder.encode(text)) scanner.push(byte)
    const usage = '{"input_tokens":5,"output_tokens":3}'.length
    if (usage <= cap) expect(scanner.finish()).toMatchObject({ usage: { input_tokens: 5 } })
  }
})

test("a full budget drops base_resp.status_code itself rather than evicting earlier error evidence (#207 round 4)", () => {
  const scanner = createResponseSalvage(128)
  const text = `{"error":{"code":"insufficient_quota"},"type":"${"t".repeat(94)}","base_resp":{"status_code":1008},"z":"${"q".repeat(128)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toEqual({ error: { code: "insufficient_quota" }, type: "t".repeat(94) })
})

test("a full 64 KiB budget evicts base_resp.status_code before the code main kept (#207 round 4)", () => {
  const cap = 65_536
  // The filler rides `status`: a usage member past USAGE_MEMBER_MAX_BYTES is dropped by design.
  const head = '{"code":"insufficient_quota","base_resp":{"status_code":1008},"status":{"pad":"'
  // code (20 bytes) and status fit the cap together; with the 4-byte status code they do not.
  const fill = "u".repeat(cap - 32)
  const scanner = createResponseSalvage(cap)
  for (const byte of encoder.encode(`${head}${fill}"}}`)) scanner.push(byte)
  expect(scanner.finish()).toMatchObject({ code: "insufficient_quota", status: { pad: fill } })
})

test("an error seen after base_resp at a full budget evicts base_resp, not itself (#207 round 5)", () => {
  const scanner = createResponseSalvage(64)
  const text = `{"usage":{"p":"${"u".repeat(50)}"},"base_resp":{"status_code":1008},"code":"q","status":"s"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toMatchObject({ code: "q", status: "s" })
})

test("an error capture that drops anyway does not take base_resp with it (#207 round 6)", () => {
  const scanner = createResponseSalvage(64)
  const text = `{"usage":{"p":"${"u".repeat(50)}"},"base_resp":{"status_code":1008},"code":"insufficient_quota"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBe(62)
  expect(scanner.finish()).toMatchObject({ base_resp: { status_code: 1008 } })
})

test("lent room stays with a kept capture and is not double-counted later (#207 round 7)", () => {
  const prefix = `{"usage":{"p":"${"u".repeat(50)}"},"base_resp":{"status_code":1008}`
  const kept = createResponseSalvage(64)
  for (const byte of encoder.encode(`${prefix},"code":"ab","error":"xyz"}`)) kept.push(byte)
  expect(kept.retainedBytes).toBe(62)
  expect(kept.finish()).not.toHaveProperty("base_resp")

  const dropped = createResponseSalvage(64)
  const text = `${prefix},"code":"insufficient_quota","error":"xyz"}`
  for (const byte of encoder.encode(text)) dropped.push(byte)
  expect(dropped.retainedBytes).toBe(63)
  const rebuilt = dropped.finish()
  expect(rebuilt).toMatchObject({ error: "xyz" })
  expect(rebuilt).not.toHaveProperty("base_resp")
})

test("a repeated base_resp parent, each copy with a code, keeps the last one (#207 round 7)", () => {
  const scanner = createResponseSalvage(64)
  const text = `{"base_resp":{"status_code":1008},"usage":{"p":"${"x".repeat(52)}"},"code":"${"c".repeat(40)}","base_resp":{"status_code":1002}}`
  for (const byte of encoder.encode(text)) {
    scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  }
  expect(scanner.finish()).toMatchObject({ base_resp: { status_code: 1002 } })
})

test.each(['{"status_msg":"x"}', "{}", "null", "5", '"s"', "[1]"])(
  "a later base_resp of %s replaces the earlier code, as JSON.parse does (#207 round 8)",
  (later) => {
    const scanner = createResponseSalvage(64)
    const text = `{"base_resp":{"status_code":1008},"base_resp":${later},"pad":"${"x".repeat(200)}"}`
    for (const byte of encoder.encode(text)) scanner.push(byte)
    const rebuilt = scanner.finish()
    expect(rebuilt?.base_resp).toBeUndefined()
  },
)

test("a parent repeat after a lend, a drop and a give-back still clears the code (#207 round 8)", () => {
  const scanner = createResponseSalvage(64)
  const text = `{"usage":{"p":"${"u".repeat(50)}"},"base_resp":{"status_code":1008},"code":"${"c".repeat(40)}","base_resp":{}}`
  for (const byte of encoder.encode(text)) {
    scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  }
  expect(scanner.finish()?.base_resp).toBeUndefined()
})

test("a status_code repeated inside one base_resp keeps the last one, as JSON.parse does (#207 round 9)", () => {
  const scanner = createResponseSalvage(64)
  const text = `{"usage":{"p":"${"u".repeat(50)}"},"base_resp":{"status_code":1008,"status_code":1002},"pad":"${"x".repeat(200)}"}`
  for (const byte of encoder.encode(text)) {
    scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  }
  expect(scanner.finish()).toMatchObject({ base_resp: { status_code: 1002 } })
})

test.each([
  "01008",
  "+1008",
  "NaN",
  '"a\tb"',
  "10 08",
  "0 1008",
  '"x"1008',
  "{}1008",
  "null 1008",
  "0 :1008",
  "0,:1008",
  '0 "x"',
  "1008,0",
])("a malformed status_code %s is dropped, never failing the salvage (#207 round 9)", (code) => {
  const scanner = createResponseSalvage(1024)
  const text = `{"usage":{"input_tokens":11,"output_tokens":22},"base_resp":{"status_code":${code}},"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toEqual({ usage: { input_tokens: 11, output_tokens: 22 } })
})

test("an invalid UTF-8 status_code is dropped, never failing the salvage (#207 round 9)", () => {
  const scanner = createResponseSalvage(1024)
  const head = encoder.encode('{"usage":{"input_tokens":11},"base_resp":{"status_code":"')
  const tail = encoder.encode(`"},"pad":"${"x".repeat(2048)}"}`)
  for (const byte of [...head, 0xff, ...tail]) scanner.push(byte)
  expect(scanner.finish()).toEqual({ usage: { input_tokens: 11 } })
})

test.each([
  '"usage":{"input_tokens":01}',
  '"type":tru',
  '"response":{"status":+1}',
  '"type":"a\tb"',
  '"status":tru',
  '"incomplete_details":{"a":01}',
  '"response":{"usage":{"x":01}}',
  '"message":{"usage":+1}',
  '"error":{"a":01}',
  '"response":{"error":{"a":01}}',
  '"response":{"incomplete_details":{"a":01}}',
  '"usage":{"input_tokens":1 2}',
  '"error":{"a":1 2}',
])("a malformed non-ceiling member %s still fails the salvage (#207 round 10)", (member) => {
  const scanner = createResponseSalvage(1024)
  const text = `{${member},"base_resp":{"status_code":1008},"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toBeNull()
})

test("a malformed optional code beside a malformed status_code still fails the salvage (#207 round 10)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"usage":{"input_tokens":1},"base_resp":{"status_code":NaN},"code":+1,"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toBeNull()
})

test("a malformed status_code before usage drops only itself (#207 round 10)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"base_resp":{"status_code":01008},"usage":{"input_tokens":11,"output_tokens":22},"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toEqual({ usage: { input_tokens: 11, output_tokens: 22 } })
})

test.each([
  [32, true],
  [33, false],
])("a %i-byte status_code is kept: %s (the 32-byte ceiling, #207 round 11)", (length, kept) => {
  const scanner = createResponseSalvage(1024)
  const code = `1${"0".repeat(length - 1)}`
  const text = `{"usage":{"input_tokens":1},"base_resp":{"status_code":${code}},"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  const rebuilt = scanner.finish()
  if (kept) expect(rebuilt).toMatchObject({ base_resp: { status_code: Number(code) } })
  else expect(rebuilt).toEqual({ usage: { input_tokens: 1 } })
})

test.each([
  '"base_resp":{"status_code":0} {"status_code":1008}',
  '"base_resp":{"status_code":0}{"status_code":1008}',
  '"base_resp":0 {"status_code":1008}',
  '"base_resp":{"status_code":0},{"status_code":1008}',
  '"base_resp" {"status_code":1008}',
  '"a":1 2,"base_resp":{"status_code":1008}',
])("invalid JSON around base_resp never yields a code (#207 round 12): %s", (members) => {
  const scanner = createResponseSalvage(1024)
  const text = `{"usage":{"input_tokens":1},${members},"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()?.base_resp).toBeUndefined()
})

test.each([
  '"base_resp":10,"base_resp":{"status_code":1008}',
  '"usage":{"input_tokens":1,"output_tokens":2},"base_resp":{"status_msg":"x","status_code":1008}',
  '"list":[1,2,{"a":3}],"base_resp":{"status_code":1008}',
])("valid JSON keeps its code (#207 round 12): %s", (members) => {
  const scanner = createResponseSalvage(1024)
  const text = `{${members},"pad":"${"x".repeat(2048)}"}`
  expect(JSON.parse(text).base_resp.status_code).toBe(1008)
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.finish()).toMatchObject({ base_resp: { status_code: 1008 } })
})

test("a violation inside an error capture that borrowed base_resp never gives the code back (#207 round 12)", () => {
  const scanner = createResponseSalvage(64)
  // A 20-digit code stays lent long enough for the violation (`1 2`) to arrive before the drop.
  const text = `{"usage":{"p":"${"u".repeat(34)}"},"base_resp":{"status_code":10080000000000000000},"code":{"a":1 2,"b":"${"z".repeat(40)}"},"pad":"${"x".repeat(200)}"}`
  for (const byte of encoder.encode(text)) {
    scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  }
  expect(scanner.finish()?.base_resp).toBeUndefined()
})

test.each([
  // A violation after the code releases it; one under an earlier root key keeps the block in force.
  ['"base_resp":{"status_code":1008},"a":1 2', { usage: { input_tokens: 1 } }],
  ['"base_resp":{"status_code":1008},"q":{"r":1 2}', { usage: { input_tokens: 1 } }],
  ['"q":{"r":1 2},"base_resp":{"status_code":1008}', { usage: { input_tokens: 1 } }],
  // The block drops only the ceiling slot: other evidence stays.
  [
    '"code":"quota","base_resp":{"status_code":0 1008}',
    { usage: { input_tokens: 1 }, code: "quota" },
  ],
])(
  "a structural violation blocks only the code, before or after it (#207 round 13): %s",
  (members, expected) => {
    const scanner = createResponseSalvage(1024)
    const text = `{"usage":{"input_tokens":1},${members},"pad":"${"x".repeat(2048)}"}`
    for (const byte of encoder.encode(text)) scanner.push(byte)
    expect(scanner.finish()).toEqual(expected)
  },
)

test("a block drops a code still being captured, so its bytes stop counting (#207 round 13)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"usage":{"input_tokens":1},"base_resp":{"status_code":1008"x"},"pad":"${"x".repeat(2048)}"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBe('{"input_tokens":1}'.length)
  expect(scanner.finish()).toEqual({ usage: { input_tokens: 1 } })
})

/**
 * A repeated root parent is replaced by its last copy, as `JSON.parse` reads it: the members
 * captured under the earlier copy are gone, not merged into the later one.
 */
test("a repeated response parent keeps no child of the copy it replaced (2.42.0)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"response":{"usage":{"input_tokens":1}},"response":{"status":"x"}}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(JSON.parse(text)).toEqual({ response: { status: "x" } })
  expect(scanner.finish()).toEqual({ response: { status: "x" } })
})

test("a repeated message parent keeps no child of the copy it replaced (2.42.0)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"message":{"usage":{"input_tokens":1}},"message":{"type":"x"}}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(JSON.parse(text)).toEqual({ message: { type: "x" } })
  // `message.type` is no slot, so the last copy holds nothing the scanner keeps.
  expect(scanner.finish()).toEqual({})
})

test("a repeated parent replaced by a plain value keeps no child of the copy it replaced (2.42.0)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"response":{"usage":{"input_tokens":1}},"response":"x"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(JSON.parse(text)).toEqual({ response: "x" })
  expect(scanner.finish()).toEqual({})
})

test("a later non-object root error keeps its own value (2.42.0)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"error":{"code":"x"},"error":"boom"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(JSON.parse(text)).toEqual({ error: "boom" })
  expect(scanner.finish()).toEqual({ error: "boom" })
})

test.each(["{}", '{"code":"x"}'])(
  "a dropped non-object error replaces the earlier %s without a stale placeholder (2.42.0)",
  (earlier) => {
    const scanner = createResponseSalvage(64)
    const text = `{"error":${earlier},"error":"${"b".repeat(40)}"}`
    for (const byte of encoder.encode(text)) scanner.push(byte)
    expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
    expect(scanner.finish()).toEqual({})
  },
)

test("an escaped slot key is matched as the key it decodes to (2.42.0)", () => {
  const scanner = createResponseSalvage(1024)
  const text = `{"\\u0075sage":{"input_tokens":1}}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(JSON.parse(text)).toEqual({ usage: { input_tokens: 1 } })
  expect(scanner.finish()).toEqual({ usage: { input_tokens: 1 } })
})

test("a slot key spelled in escapes is matched, and a key that cannot be one is not (2.42.0)", () => {
  const run = (text: string) => {
    const scanner = createResponseSalvage(1024)
    for (const byte of encoder.encode(text)) scanner.push(byte)
    return scanner.finish()
  }
  expect(run(`{"\\u0075\\u0073\\u0061\\u0067\\u0065":{"input_tokens":1}}`)).toEqual({
    usage: { input_tokens: 1 },
  })
  // Not pure ASCII, an invalid escape, and a raw key over the 32-byte bound: no slot, no frame.
  expect(run(`{"usag\\u00e9":1}`)).toEqual({})
  expect(run(`{"\\xusage":1}`)).toEqual({})
  expect(run(`{"${"u".repeat(40)}":1}`)).toEqual({})
})

test("an escaped repeat of a literal slot yields at the cap instead of failing the frame (2.42.0)", () => {
  const scanner = createResponseSalvage(64)
  // One slot spelled twice: the escaped copy replaces the literal one, whose bytes are released
  // before the replacement is captured. At the cap the replacement gives way instead of failing
  // the frame, so the later `status` survives, as it does in the frozen 2.41.0 scanner.
  const text = `{"usage":0,"\\u0075sage":{"pad":"${"p".repeat(65)}"},"status":"completed"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  // The slot reads as absent: the earlier literal value is not resurrected, since `JSON.parse`
  // reads the escaped copy as the member.
  expect(scanner.finish()).toEqual({ status: "completed" })
})

test("an escaped repeat of a literal slot gives way when a later member needs the room (2.42.0)", () => {
  const scanner = createResponseSalvage(64)
  // The escaped copy fits on its own but not beside the later `status`: it gives way before the
  // frame fails, so the member is lost and the frame survives.
  const text = `{"usage":0,"\\u0075sage":{"pad":"${"p".repeat(45)}"},"status":"completed"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  expect(scanner.finish()).toEqual({ status: "completed" })
})

test("an identical escaped repeat of a literal slot keeps that slot at the cap (2.42.0)", () => {
  const scanner = createResponseSalvage(64)
  const usage = { pad: "p".repeat(45) }
  const value = JSON.stringify(usage)
  // The escaped copy holds the value the literal slot held, so it is that slot — not a
  // replacement of it: the optional `code` yields its room instead of borrowing the slot's.
  const text = `{"usage":${value},"\\u0075sage":${value},"code":"12345678"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  expect(scanner.finish()).toEqual({ usage })
})

test("an equivalent escaped repeat keeps the slot the literal spellings filled (2.42.0)", () => {
  const scanner = createResponseSalvage(64)
  const usage = { pad: "p".repeat(43) }
  const value = JSON.stringify(usage)
  // The escaped copy spells the same value longer — five bytes for one padding character — and
  // arrives once the literal slot and the status have filled the budget. Its canonical form is
  // what the value costs, so it fits the room the literal slot freed and the slot survives.
  const expanded = value.replace("p".repeat(43), `\\u0070${"p".repeat(42)}`)
  const text = `{"usage":${value},"status":"completed","\\u0075sage":${expanded}}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  expect(scanner.finish()).toEqual({ usage, status: "completed" })
})

test("an expanded numeric repeat keeps the slot the literal spellings filled (2.42.0)", () => {
  const scanner = createResponseSalvage(64)
  // `1.000…0` is the same value as `1`, spelled sixty-five bytes longer: the repeat's canonical
  // form is one byte, so the slot the frozen scanner kept survives.
  const text = `{"usage":1,"\\u0075sage":1.${"0".repeat(64)},"status":"completed"}`
  for (const byte of encoder.encode(text)) scanner.push(byte)
  expect(scanner.retainedBytes).toBeLessThanOrEqual(64)
  expect(scanner.finish()).toEqual({ usage: 1, status: "completed" })
})

test("an over-cap frame the stream ends inside reads as trailing; one that ends malformed, as salvage", () => {
  const lost: (string | undefined)[] = []
  const observe = (text: string) => {
    const observer = createResponseObserver({
      dialect: "openai-responses",
      operation: "messages",
      contentType: "text/event-stream",
      maximumObservationBytes: 1024,
      descriptor: { terminalPolicy: "evidence-only", lost: (event) => lost.push(event) },
    })
    feed(observer, text, 333)
    return observer.finish()
  }
  const completed = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { instructions: PADDING.slice(0, 5000), usage: { input_tokens: 1 } } })}`
  expect(observe(completed.slice(0, 3000))).toMatchObject({
    evidenceUnavailable: true,
    unavailableReason: "trailing",
    terminal: "none",
    usageStated: false,
  })
  expect(observe(`${completed.slice(0, 3000)}\n\n`)).toMatchObject({ unavailableReason: "salvage" })
  expect(lost).toEqual(["response.completed", "response.completed"])
})

test("a refused frame still yields the usage it stated whole, and nothing cut inside one", () => {
  const usage = { input_tokens: 7, output_tokens: 2 }
  const whole = JSON.stringify({
    type: "response.completed",
    response: { usage, status: "completed", instructions: "x".repeat(100) },
  })
  const read = (text: string) => {
    const scanner = createResponseSalvage(CAP)
    const bytes = encoder.encode(text)
    scanner.pushChunk(bytes, 0, bytes.length)
    return { body: scanner.finish(), loss: scanner.loss, usage: scanner.usage() }
  }
  // Cut inside a later string: the frame is refused, its closed usage is not.
  const cut = read(whole.slice(0, whole.indexOf("xxxx")))
  expect(cut).toMatchObject({ body: null, loss: "in-string" })
  // Only the usage and the type it is keyed on: never the status a refused frame would claim.
  expect(cut.usage).toEqual({ type: "response.completed", response: { usage } })
  expect(read(`${whole}{}`).usage).toEqual({ type: "response.completed", response: { usage } })
  // Cut inside the usage object: nothing closed, nothing recovered.
  expect(read(whole.slice(0, whole.indexOf('"output_tokens"'))).usage).toBeNull()
})

// Review of #632: a malformed root `type` after a whole usage must not cost the usage; the reader
// falls back to the SSE event name.
test("a malformed type does not cost the usage before it: the event name keys the read", () => {
  const usage = { input_tokens: 1200, output_tokens: 34 }
  const data = `{"response":{"usage":${JSON.stringify(usage)},"instructions":"${"x".repeat(70_000)}"},"type":tru}`
  const scanner = createResponseSalvage(CAP)
  const bytes = encoder.encode(data)
  scanner.pushChunk(bytes, 0, bytes.length)
  expect(scanner.finish()).toBeNull()
  expect(scanner.usage()).toEqual({ response: { usage } })

  const observer = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: CAP,
  })
  feed(observer, `event: response.completed\ndata: ${data}\n\n`)
  const facts = observer.finish()
  expect(facts.usageStated).toBe(true)
  expect(facts.counts.tokensIn).toBe(1200)
  expect(facts.terminal).toBe("none")
})
