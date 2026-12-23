import { expect, test } from "bun:test"
import type { ResponseObservationSpec } from "../../../src/services/usage"
import { createResponseObserver } from "../../../src/services/usage"

const encoder = new TextEncoder()
function json(dialect: ResponseObservationSpec["dialect"], text: string) {
  const observer = createResponseObserver({
    dialect,
    operation: "messages",
    contentType: "application/json",
    maximumObservationBytes: 4096,
  })
  observer.observe(encoder.encode(text))
  return observer.finish()
}
test("inclusive Chat/Responses cache is subtracted once; Anthropic input is already uncached", () => {
  expect(
    json(
      "openai-responses",
      '{"usage":{"input_tokens":100,"output_tokens":5,"input_tokens_details":{"cached_tokens":40}}}',
    ).counts,
  ).toEqual({ tokensIn: 60, tokensOut: 5, cacheReadTokens: 40, cacheWriteTokens: 0 })
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":40}}}',
    ).counts.tokensIn,
  ).toBe(60)
  expect(
    json(
      "anthropic",
      '{"usage":{"input_tokens":100,"output_tokens":5,"cache_read_input_tokens":40,"cache_creation_input_tokens":10}}',
    ).counts,
  ).toEqual({ tokensIn: 100, tokensOut: 5, cacheReadTokens: 40, cacheWriteTokens: 10 })
})
test("whole JSON values obey persistence domain without numeric-prefix corruption", () => {
  for (const [raw, value] of [
    ["2147483647", 2147483647],
    ["1e3", 1000],
    ["1.0", 1],
    ["0", 0],
  ] as const) {
    const facts = json("openai-chat", `{"usage":{"prompt_tokens":${raw}}}`)
    expect(facts.usageInvalid).toBe(false)
    expect(facts.counts.tokensIn).toBe(value)
  }
  for (const raw of ["2147483648", "1e20", "1e-3", "1.5", "-1", '"100"', "null"]) {
    const facts = json("openai-chat", `{"usage":{"prompt_tokens":${raw}}}`)
    expect(facts.usageInvalid).toBe(true)
    expect(facts.counts.tokensIn).toBe(0)
  }
})
test("invalid atomic sample preserves previous complete reading; valid sample never mixes independent maxima", () => {
  const observer = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 4096,
  })
  const sample = (input: number, cache: number, output: number) =>
    observer.observe(
      encoder.encode(
        `data: {"type":"response.completed","response":{"usage":{"input_tokens":${input},"output_tokens":${output},"input_tokens_details":{"cached_tokens":${cache}}}}}\n\n`,
      ),
    )
  sample(100, 80, 5)
  const held = observer.snapshot()
  sample(10, 11, 999)
  expect(observer.snapshot().counts).toEqual(held.counts)
  expect(observer.snapshot().usageInvalid).toBe(true)
  sample(200, 10, 9)
  expect(observer.finish().counts).toEqual({
    tokensIn: 190,
    tokensOut: 9,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
  })
  expect(held.counts.cacheReadTokens).toBe(80)
  expect(Object.isFrozen(held.counts)).toBe(true)
})
test("token-looking content and arbitrary nested usage do not count", () => {
  for (const text of [
    JSON.stringify({ content: '{"usage":{"input_tokens":999}}' }),
    '{"output":[{"usage":{"input_tokens":999}}]}',
    '{"input_tokens":999}',
    '{"usage":{"total_tokens":999}}',
  ]) {
    expect(json("openai-responses", text).counts.tokensIn).toBe(0)
  }
})
test("count-tokens never spends; embeddings need no generation completion marker", () => {
  for (const operation of ["count-tokens", "embeddings"] as const) {
    const observer = createResponseObserver({
      dialect: "openai-chat",
      operation,
      contentType: "application/json",
      maximumObservationBytes: 4096,
      descriptor: { terminalPolicy: "require-completion" },
    })
    observer.observe(encoder.encode('{"usage":{"prompt_tokens":12}}'))
    expect(observer.finish().counts.tokensIn).toBe(operation === "count-tokens" ? 0 : 12)
    expect(observer.finish().failure).toBeNull()
  }
})

test("null usage/details placeholders are absent evidence rather than malformed token counts", () => {
  expect(json("openai-chat", '{"usage":null}').usageInvalid).toBe(false)
  expect(
    json("openai-chat", '{"usage":{"prompt_tokens":100,"prompt_tokens_details":null}}').counts
      .tokensIn,
  ).toBe(100)
})

test("Anthropic input/cache bundle remains atomic while output-only deltas preserve it", () => {
  const observer = createResponseObserver({
    dialect: "anthropic",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 4096,
  })
  const send = (usage: unknown, start = false) =>
    observer.observe(
      encoder.encode(
        `data: ${JSON.stringify(start ? { type: "message_start", message: { usage } } : { type: "message_delta", usage })}\n\n`,
      ),
    )
  send({ input_tokens: 100, cache_read_input_tokens: 80 }, true)
  send({ output_tokens: 7 })
  expect(observer.snapshot().counts).toMatchObject({
    tokensIn: 100,
    cacheReadTokens: 80,
    tokensOut: 7,
  })
  send({ input_tokens: 200 }, true)
  expect(observer.snapshot().counts).toMatchObject({
    tokensIn: 200,
    cacheReadTokens: 0,
    tokensOut: 7,
  })
  send({ cache_read_input_tokens: 90, output_tokens: 999 })
  expect(observer.finish().counts).toMatchObject({
    tokensIn: 200,
    cacheReadTokens: 0,
    tokensOut: 7,
  })
  expect(observer.finish().usageInvalid).toBe(true)
})

test("a message_delta restating input without cache fields keeps the cache the start reported", () => {
  // Prod fingerprint (MiniMax / z.ai Anthropic-compatible): the final delta repeats input_tokens and
  // omits the cache fields, which zeroed the cache read message_start had reported.
  const observer = createResponseObserver({
    dialect: "anthropic",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 4096,
  })
  const send = (event: unknown) =>
    observer.observe(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
  send({
    type: "message_start",
    message: {
      usage: { input_tokens: 30, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 },
    },
  })
  send({ type: "message_delta", usage: { input_tokens: 30, output_tokens: 12 } })
  expect(observer.snapshot().counts).toEqual({
    tokensIn: 30,
    tokensOut: 12,
    cacheReadTokens: 900,
    cacheWriteTokens: 50,
  })
  // A delta that does state a cache field still replaces that field alone.
  send({ type: "message_delta", usage: { input_tokens: 30, cache_read_input_tokens: 950 } })
  expect(observer.finish().counts).toMatchObject({ cacheReadTokens: 950, cacheWriteTokens: 50 })
})

test("openai-chat cache writes OpenRouter reports are read and kept out of uncached input", () => {
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":40,"cache_write_tokens":25}}}',
    ).counts,
  ).toEqual({ tokensIn: 35, tokensOut: 5, cacheReadTokens: 40, cacheWriteTokens: 25 })
})

test("DeepSeek's prompt_cache_hit_tokens counts as a cache read", () => {
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_cache_hit_tokens":64,"prompt_cache_miss_tokens":36}}',
    ).counts,
  ).toEqual({ tokensIn: 36, tokensOut: 5, cacheReadTokens: 64, cacheWriteTokens: 0 })
})

test("Together's top-level cached_tokens counts as a cache read; the nested count wins", () => {
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"cached_tokens":64}}',
    ).counts,
  ).toEqual({ tokensIn: 36, tokensOut: 5, cacheReadTokens: 64, cacheWriteTokens: 0 })
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":100,"completion_tokens":5,"cached_tokens":64,"prompt_tokens_details":{"cached_tokens":40}}}',
    ).counts.cacheReadTokens,
  ).toBe(40)
})

test("null cache counts are absent, not a malformed sample", () => {
  // Anthropic types both as `integer | null`, and an upstream without a cache states null.
  const none = '"cache_creation_input_tokens":null,"cache_read_input_tokens":null'
  const whole = json("anthropic", `{"usage":{"input_tokens":1200,"output_tokens":30,${none}}}`)
  expect(whole.usageInvalid).toBe(false)
  expect(whole.counts).toEqual({
    tokensIn: 1200,
    tokensOut: 30,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  })
  const chat = json(
    "openai-chat",
    '{"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":null,"cache_write_tokens":null}}}',
  )
  expect(chat.usageInvalid).toBe(false)
  expect(chat.counts.tokensIn).toBe(100)

  const observer = createResponseObserver({
    dialect: "anthropic",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 4096,
  })
  observer.observe(
    encoder.encode(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":1200,"output_tokens":1,"cache_read_input_tokens":80}}}\n\n' +
        `data: {"type":"message_delta","usage":{"output_tokens":30,${none}}}\n\n`,
    ),
  )
  // A null in the delta restates nothing, so the cache read the start reported stands.
  expect(observer.finish()).toMatchObject({
    usageInvalid: false,
    counts: { tokensIn: 1200, tokensOut: 30, cacheReadTokens: 80 },
  })
})

test("reasoning billed outside completion_tokens is output, and is never counted twice", () => {
  // xAI's API reference example: 32 + 9 + 94 = 135.
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":32,"completion_tokens":9,"total_tokens":135,"completion_tokens_details":{"reasoning_tokens":94}}}',
    ).counts,
  ).toMatchObject({ tokensIn: 32, tokensOut: 103, reasoningTokens: 94 })
  // Gemini states the thinking only in the total.
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":758,"completion_tokens":102,"total_tokens":1725}}',
    ).counts,
  ).toMatchObject({ tokensIn: 758, tokensOut: 967 })
  // Thinking spent the whole answer: no completion count, only a total.
  expect(
    json("openai-chat", '{"usage":{"prompt_tokens":10,"total_tokens":74}}').counts.tokensOut,
  ).toBe(64)
  // The same answer with the thinking already inside completion_tokens, and OpenAI's own shape.
  for (const details of ["", ',"completion_tokens_details":{"reasoning_tokens":865}'])
    expect(
      json(
        "openai-chat",
        `{"usage":{"prompt_tokens":758,"completion_tokens":967,"total_tokens":1725${details}}}`,
      ).counts.tokensOut,
    ).toBe(967)
  // A total below its parts, or one that is no count, takes nothing away and invalidates nothing.
  for (const total of ["100", '"1725"', "null", "-1"]) {
    const facts = json(
      "openai-chat",
      `{"usage":{"prompt_tokens":758,"completion_tokens":102,"total_tokens":${total}}}`,
    )
    expect(facts.usageInvalid).toBe(false)
    expect(facts.counts.tokensOut).toBe(102)
  }
})

// 07.8: the TTL split is read beside the write total, never instead of it.
test("an Anthropic cache write carries its stated 1-hour part, bounded by the write", () => {
  expect(
    json(
      "anthropic",
      '{"usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":300,"cache_creation":{"ephemeral_5m_input_tokens":100,"ephemeral_1h_input_tokens":200}}}',
    ).counts,
  ).toEqual({
    tokensIn: 10,
    tokensOut: 2,
    cacheReadTokens: 0,
    cacheWriteTokens: 300,
    cacheWrite1hTokens: 200,
  })
  const malformed = json(
    "anthropic",
    '{"usage":{"input_tokens":10,"output_tokens":2,"cache_creation_input_tokens":300,"cache_creation":{"ephemeral_1h_input_tokens":"x"}}}',
  )
  expect(malformed.usageInvalid).toBe(false)
  expect(malformed.counts.cacheWriteTokens).toBe(300)
  expect(malformed.counts.cacheWrite1hTokens).toBeUndefined()
})

test("a streamed split from message_start survives a message_delta that restates only output", () => {
  const observer = createResponseObserver({
    dialect: "anthropic",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 4096,
  })
  observer.observe(
    encoder.encode(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1,"cache_creation_input_tokens":50,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":50}}}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n',
    ),
  )
  expect(observer.finish().counts).toMatchObject({
    cacheWriteTokens: 50,
    cacheWrite1hTokens: 50,
    tokensOut: 9,
  })
})
test("reasoning tokens an OpenAI dialect states are read; Anthropic states none, so none is invented", () => {
  // Prod fingerprint (plan 101 slice 09, R3): GPT behind the Anthropic wire. The upstream states
  // its reasoning count inside the output; the Anthropic answer has no field for it, so the
  // usage row is the only place it can survive.
  expect(
    json(
      "openai-responses",
      '{"usage":{"input_tokens":10,"output_tokens":50,"output_tokens_details":{"reasoning_tokens":42}}}',
    ).counts,
  ).toEqual({
    tokensIn: 10,
    tokensOut: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 42,
  })
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":10,"completion_tokens":50,"completion_tokens_details":{"reasoning_tokens":7}}}',
    ).counts.reasoningTokens,
  ).toBe(7)
  // A stated zero is a measurement and is kept.
  expect(
    json(
      "openai-chat",
      '{"usage":{"prompt_tokens":10,"completion_tokens":50,"completion_tokens_details":{"reasoning_tokens":0}}}',
    ).counts.reasoningTokens,
  ).toBe(0)
  // Unstated is absent, never zero.
  expect(
    json("openai-chat", '{"usage":{"prompt_tokens":10,"completion_tokens":50}}').counts,
  ).not.toHaveProperty("reasoningTokens")
  expect(
    json("anthropic", '{"usage":{"input_tokens":10,"output_tokens":50}}').counts,
  ).not.toHaveProperty("reasoningTokens")
  // A malformed reasoning count loses the reasoning count only; the reading still stands.
  const malformed = json(
    "openai-responses",
    '{"usage":{"input_tokens":10,"output_tokens":50,"output_tokens_details":{"reasoning_tokens":-1}}}',
  )
  expect(malformed.usageInvalid).toBe(false)
  expect(malformed.counts.tokensOut).toBe(50)
  expect(malformed.counts).not.toHaveProperty("reasoningTokens")
})
