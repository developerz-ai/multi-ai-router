import { describe, expect, test } from "bun:test"
import { createResponseObserver } from "../../../src/services/usage"
import { createResponseSalvage } from "../../../src/services/usage/response-salvage"
import {
  USAGE_MEMBER_MAX_BYTES,
  usageMemberFilter,
} from "../../../src/services/usage/response-salvage-usage"

/**
 * Prod 2026-12-08 (v2.87.1): 759 Codex successes in 24 h on one account logged `upstream usage
 * unread` with `salvageLoss: over-budget`, frames 120–365 KB. The Codex backend now states
 * `response.usage.attribution.items` — a token breakdown per input item — so on a long session the
 * `usage` member alone outgrew the 64 KB salvage budget and the whole frame was refused. Shape from
 * a live probe of the frame's keys (no values) through the router.
 */

const encoder = new TextEncoder()
const CAP = 65_536

function attribution(items: number) {
  const entry = { input_tokens: 812, cached_tokens: 640, cache_write_tokens: 0, output_tokens: 0 }
  return {
    items: Object.fromEntries(
      Array.from({ length: items }, (_, at) => [`msg_${String(at).padStart(50, "0")}`, entry]),
    ),
    request_fields: { instructions: entry, tools: entry },
  }
}

const USAGE = {
  input_tokens: 182_000,
  input_tokens_details: {
    cached_tokens: 170_000,
    cache_write_tokens: 0,
    cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
  },
  output_tokens: 412,
  output_tokens_details: { reasoning_tokens: 128 },
  total_tokens: 182_412,
}

function completed(items: number): string {
  const response = {
    id: "resp_1",
    object: "response",
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: "x".repeat(40_000),
    output: [{ type: "function_call", id: "fc_1", status: "completed", arguments: "{}" }],
    usage: { ...USAGE, attribution: attribution(items) },
    tool_usage: { web_search: { num_requests: 0 } },
  }
  return JSON.stringify({ type: "response.completed", sequence_number: 40, response })
}

function salvage(text: string) {
  const scanner = createResponseSalvage(CAP)
  const bytes = encoder.encode(text)
  scanner.pushChunk(bytes, 0, bytes.length)
  return { scanner, body: scanner.finish() }
}

describe("a Codex usage attribution breakdown", () => {
  test("no longer fails the frame over budget: the counters survive", () => {
    const text = completed(1500)
    expect(encoder.encode(JSON.stringify(attribution(1500))).length).toBeGreaterThan(CAP)
    const { scanner, body } = salvage(text)
    expect(scanner.loss).toBeNull()
    expect(body).toEqual({
      type: "response.completed",
      response: { status: "completed", error: null, incomplete_details: null, usage: USAGE },
    })
    expect(scanner.retainedBytes).toBeLessThanOrEqual(CAP)
  })

  test("the observer reads its counts", () => {
    const observer = createResponseObserver({
      dialect: "openai-responses",
      operation: "messages",
      contentType: "text/event-stream",
      maximumObservationBytes: CAP,
      descriptor: { terminalPolicy: "evidence-only" },
    })
    const bytes = encoder.encode(`event: response.completed\ndata: ${completed(1500)}\n\n`)
    for (let at = 0; at < bytes.length; at += 4096) observer.observe(bytes.subarray(at, at + 4096))
    const facts = observer.finish()
    expect(facts.counts).toMatchObject({
      tokensIn: 12_000,
      cacheReadTokens: 170_000,
      tokensOut: 412,
      reasoningTokens: 128,
    })
  })
})

describe("an over-cap frame with malformed usage separators", () => {
  test.each(['{"input_tokens":5,}', '{"input_tokens":5,,"output_tokens":1}'])(
    "%s stays unparseable",
    (usage) => {
      const text = `{"type":"response.completed","response":{"instructions":"${"x".repeat(70_000)}","usage":${usage}}}`
      const { scanner, body } = salvage(text)
      expect(body).toBeNull()
      expect(scanner.loss).toBe("slot-unparseable")
      expect(scanner.usage()).toBeNull()
    },
  )
})

describe("a usage the filter cannot state truthfully is lost, never stale or fixed up", () => {
  const frame = (usage: string) =>
    `{"type":"response.completed","response":{"instructions":"${"x".repeat(70_000)}","usage":${usage}}}`
  const meta = "m".repeat(5000)

  test.each([
    ["an escaped last copy of a kept key", `{"d":{"c":200},"\\u0064":{"c":100,"m":"${meta}"}}`],
    ["an oversized member with no colon", `{"input_tokens":5,"attribution"${meta}}`],
    ["a key past the ceiling", `{"input_tokens":5,"${meta}":1}`],
  ])("%s", (_, usage) => {
    const { scanner, body } = salvage(frame(usage))
    expect(body).toBeNull()
    expect(scanner.loss).toBe("slot-unparseable")
    expect(scanner.usage()).toBeNull()
  })

  test("a dropped middle copy is harmless when a later copy is kept", () => {
    const usage = `{"input_tokens":5,"d":{"c":200},"d":{"c":1,"m":"${meta}"},"d":{"c":100}}`
    expect(salvage(frame(usage)).body).toMatchObject({
      response: { usage: { input_tokens: 5, d: { c: 100 } } },
    })
  })

  test("an escaped earlier copy is replaced by the kept last one", () => {
    const usage = `{"\\u0064":{"c":1,"m":"${meta}"},"d":{"c":100}}`
    expect(salvage(frame(usage)).body).toMatchObject({ response: { usage: { d: { c: 100 } } } })
  })
})

describe("usageMemberFilter", () => {
  const run = (json: string, max = USAGE_MEMBER_MAX_BYTES) => {
    const out: number[] = []
    const sink = usageMemberFilter((byte) => {
      out.push(byte)
      return true
    }, max)
    for (const byte of encoder.encode(json)) sink(byte)
    return new TextDecoder().decode(Uint8Array.from(out))
  }

  test("keeps small members verbatim", () => {
    const json = '{"a":1,"b":{"c":[1,2]},"d":"x,}\\"{"}'
    expect(run(json)).toBe(json)
  })

  test("drops an oversized member first, middle or last and stays valid JSON", () => {
    const big = `"${"y".repeat(40)}"`
    expect(run(`{"big":${big},"a":1}`, 16)).toBe('{"a":1}')
    expect(run(`{"a":1,"big":${big},"b":2}`, 16)).toBe('{"a":1,"b":2}')
    expect(run(`{"a":1,"big":{"n":${big}}}`, 16)).toBe('{"a":1}')
    expect(run(`{"big":${big}}`, 16)).toBe("{}")
  })

  test("an empty member position poisons the usage instead of turning malformed JSON valid", () => {
    for (const json of [
      '{"a":1,}',
      '{,"a":1}',
      '{"a":1,,"b":2}',
      '{"a":1,"big":"yyyyyyyyyyyyyyyyyyyy",}',
    ])
      expect(() => JSON.parse(run(json, 16))).toThrow()
    expect(run("{}")).toBe("{}")
  })

  test("a dropped last copy of a key poisons the usage, so the earlier copy never reads stale", () => {
    const big = `"${"y".repeat(40)}"`
    expect(() => JSON.parse(run(`{"d":{"c":200},"d":{"c":100,"m":${big}}}`, 24))).toThrow()
    expect(JSON.parse(run(`{"d":{"c":1,"m":${big}},"d":{"c":100}}`, 24))).toEqual({ d: { c: 100 } })
  })

  test("a value that is not an object passes through", () => {
    expect(run("null")).toBe("null")
    expect(run("[1,2]", 1)).toBe("[1,2]")
  })

  test("stops when the sink stops", () => {
    let calls = 0
    const sink = usageMemberFilter(() => ++calls < 2)
    expect(sink(123)).toBe(true)
    for (const byte of encoder.encode('"a":1}')) sink(byte)
    expect(sink(125)).toBe(false)
  })
})
