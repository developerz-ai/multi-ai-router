import { describe, expect, test } from "bun:test"
import { httpDriver } from "../../../src/providers"
import { geminiModelListing } from "../../../src/providers/drivers/gemini-models"
import { dailyAllowanceReset } from "../../../src/providers/drivers/gemini-quota"
import { signForeignToolCalls } from "../../../src/providers/drivers/gemini-thought-signature"
import { anthropicToOpenAiChatRequest } from "../../../src/services/translate/anthropic-to-openai-chat/request"
import { openAiResponsesToOpenAiChatRequest } from "../../../src/services/translate/openai-responses-to-openai-chat/request"
import {
  geminiBadKeyBody,
  geminiBillingBody,
  geminiOverloadBody,
  geminiRateLimitBody,
  geminiUnauthenticatedBody,
  response,
} from "./fixtures"

/**
 * Gemini's compatibility surface as it answers in production: every error inside a one-element
 * array. Prod 2026-11-23/24 recorded each Gemini `429`, `503` and `400` as `http-status:…`, with no
 * upstream message and no reset.
 */

const gemini = httpDriver("gemini")

function classify(status: number, body: unknown, headers: Record<string, string> = {}) {
  const result = gemini?.classifyFailure(response(status, { body: [body], headers }))
  if (result === undefined || result === null) throw new Error("expected a failure")
  return result
}

const refusal = (message: string, status = "INVALID_ARGUMENT") => ({
  error: { code: 400, message, status },
})

describe("gemini errors arrive wrapped in an array", () => {
  test.each([
    [429, geminiRateLimitBody, "rate-limited", "gemini:RESOURCE_EXHAUSTED"],
    [400, geminiBillingBody, "credits-exhausted", "gemini:billing-stopped"],
    [401, geminiUnauthenticatedBody, "auth", "gemini:auth-status"],
    [400, geminiBadKeyBody, "auth", "gemini:api-key-invalid"],
    [503, geminiOverloadBody, "overloaded", "gemini:UNAVAILABLE"],
  ] as const)("%d is read as the object inside it", (status, body, kind, signal) => {
    const result = classify(status, body)

    expect(result.kind).toBe(kind)
    expect(result.signal).toBe(signal)
    expect(result.message).toBe(body.error.message)
  })

  test("the retry delay is read through the wrapper too", () => {
    const { rateLimit } = classify(429, geminiRateLimitBody)

    expect(rateLimit?.retryAfterSeconds).toBe(31)
    expect(rateLimit?.resetSource).toBe("provider-reported")
  })

  test("an empty or longer array is no envelope: the status decides", () => {
    for (const body of [[], [geminiRateLimitBody, geminiRateLimitBody]])
      expect(gemini?.classifyFailure(response(429, { body }))?.signal).toBe("http-status:429")
  })
})

describe("a gemini balance and a gemini cap", () => {
  const exhausted = (code: number, message: string) => ({
    error: { code, message, status: "RESOURCE_EXHAUSTED" },
  })
  const PREPAY =
    "Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing."

  // aistudio.google.com/docs/billing states `402`; discuss.ai.google.dev/t/169541 and /t/185524 show
  // the sentence on a `429` and on a `402`, both under the status name a throttle uses.
  test.each([
    [402, PREPAY],
    [429, PREPAY],
    [402, "Payment required"],
  ])("%d %s is a human's", (status, message) => {
    expect(classify(status, exhausted(status, message)).kind).toBe("credits-exhausted")
  })

  test("a monthly spending cap reopens on a clock, asked once an hour", () => {
    const message = "Your project has exceeded its monthly spending cap."
    const result = classify(429, exhausted(429, message))

    expect(result.kind).toBe("rate-limited")
    expect(result.signal).toBe("gemini:monthly-cap")
    expect(result.rateLimit?.retryAfterSeconds).toBe(3600)
    expect(result.rateLimit?.resetSource).toBe("estimated")
  })
})

describe("a spent gemini day", () => {
  const daily = (quotaId: string) => ({
    error: {
      code: 429,
      message: "You exceeded your current quota",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            { quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" },
            { quotaId },
          ],
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "31s" },
      ],
    },
  })
  const perDay = daily("GenerateRequestsPerDayPerProjectPerModel-FreeTier")

  test("waits for midnight Pacific, estimated, instead of the pacing hint", () => {
    const { rateLimit } = classify(429, perDay, { date: "Tue, 24 Nov 2026 04:00:00 GMT" })

    expect(rateLimit?.limited).toBe(true)
    expect(rateLimit?.resetsAt).toEqual(new Date("2026-11-24T08:00:00.000Z"))
    expect(rateLimit?.retryAfterSeconds).toBeUndefined()
    expect(rateLimit?.resetSource).toBe("estimated")
  })

  test("with no Date header states no reset at all, the hint included", () => {
    const { rateLimit } = classify(429, perDay)

    expect(rateLimit?.limited).toBe(true)
    expect(rateLimit?.resetsAt).toBeUndefined()
    expect(rateLimit?.retryAfterSeconds).toBeUndefined()
    expect(rateLimit?.resetSource).toBe("unknown")
  })

  test("a per-minute violation keeps the hint", () => {
    const perMinute = daily("GenerateContentInputTokensPerModelPerMinute-FreeTier")
    expect(classify(429, perMinute).rateLimit?.retryAfterSeconds).toBe(31)
  })

  test.each([
    ["summer time", "Wed, 15 Jul 2026 12:00:00 GMT", "2026-07-16T07:00:00.000Z"],
    [
      "exactly midnight names the next",
      "Tue, 24 Nov 2026 08:00:00 GMT",
      "2026-11-25T08:00:00.000Z",
    ],
    ["the day clocks go forward", "Sun, 08 Mar 2026 09:00:00 GMT", "2026-03-09T07:00:00.000Z"],
    ["the day clocks go back", "Sun, 01 Nov 2026 08:00:00 GMT", "2026-11-02T08:00:00.000Z"],
    ["a year end", "Thu, 31 Dec 2026 20:00:00 GMT", "2027-01-01T08:00:00.000Z"],
  ])("%s", (_label, date, expected) => {
    expect(dailyAllowanceReset(new Headers({ date }))).toEqual(new Date(expected))
  })

  test("an unreadable Date is no reset", () => {
    expect(dailyAllowanceReset(new Headers({ date: "soon" }))).toBeNull()
  })
})

describe("a refusal of Google's wire moves to another vendor", () => {
  test.each([
    ["Function call is missing a thought_signature in functionCall parts.", "thought-signature"],
    ["Thought signature is not valid.", "thought-signature"],
    [
      'Invalid JSON payload received. Unknown name "reasoning": Cannot find field.',
      "unknown-field",
    ],
  ])("%s", (message, rule) => {
    const result = classify(400, refusal(message))

    expect(result.kind).toBe("invalid-request")
    expect(result.providerScoped).toBe(true)
    expect(result.signal).toBe(`gemini:${rule}`)
  })

  test("any other bad request is bad everywhere, and a client's quoted words move nothing", () => {
    for (const message of [
      "Request contains an invalid argument.",
      'Model "thought_signature" is bad.',
    ]) {
      const result = classify(400, refusal(message))
      expect(result.kind).toBe("invalid-request")
      expect(result.providerScoped).toBeUndefined()
    }
  })
})

describe("thought_signature preservation toward openai-chat targets", () => {
  test.each(["anthropic", "responses"])("preserves nested Gemini metadata from %s", (dialect) => {
    const extra_content = { google: { thought_signature: "issued_nested" } }
    const out =
      dialect === "anthropic"
        ? anthropicToOpenAiChatRequest({
            model: "m",
            max_tokens: 10,
            messages: [
              {
                role: "assistant",
                content: [{ type: "tool_use", id: "c", name: "f", input: {}, extra_content }],
              },
            ],
          })
        : openAiResponsesToOpenAiChatRequest({
            model: "m",
            input: [
              { type: "function_call", call_id: "c", name: "f", arguments: "{}", extra_content },
            ],
          })
    const wire = JSON.parse(
      new TextDecoder().decode(signForeignToolCalls(new TextEncoder().encode(JSON.stringify(out)))),
    )
    expect(wire.messages[0].tool_calls[0].extra_content.google.thought_signature).toBe(
      "issued_nested",
    )
  })

  test.each([null, 7, {}, false])(
    "ignores non-string Anthropic signature %p",
    (thought_signature) => {
      const out = anthropicToOpenAiChatRequest({
        model: "m",
        max_tokens: 10,
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "c", name: "f", input: {}, thought_signature }],
          },
        ],
      })
      const message = out.messages[0]
      if (message?.role !== "assistant") throw new Error("expected assistant")
      expect(message.tool_calls?.[0]?.extra_content).toBeUndefined()
    },
  )

  test.each(["anthropic", "responses"])(
    "nested signature takes precedence and malformed metadata falls back for %s",
    (dialect) => {
      for (const [extra_content, expected] of [
        [{ google: { thought_signature: "nested" } }, "nested"],
        [{ google: { thought_signature: "" } }, "flat"],
        [{ google: { thought_signature: null } }, "flat"],
        [null, "flat"],
      ] as const) {
        const metadata = { thought_signature: "flat", extra_content }
        const out =
          dialect === "anthropic"
            ? anthropicToOpenAiChatRequest({
                model: "m",
                max_tokens: 10,
                messages: [
                  {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "c", name: "f", input: {}, ...metadata }],
                  },
                ],
              })
            : openAiResponsesToOpenAiChatRequest({
                model: "m",
                input: [
                  { type: "function_call", call_id: "c", name: "f", arguments: "{}", ...metadata },
                ],
              })
        const message = out.messages[0]
        if (message?.role !== "assistant") throw new Error("expected assistant")
        expect(message.tool_calls?.[0]?.extra_content?.google.thought_signature).toBe(expected)
      }
    },
  )
  test("anthropic→openai-chat carries a Gemini-issued thought_signature through", () => {
    const out = anthropicToOpenAiChatRequest({
      model: "claude-opus-4-6",
      max_tokens: 100,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "thinking..." },
            {
              type: "tool_use",
              id: "call_1",
              name: "get_weather",
              input: { city: "Berlin" },
              thought_signature: "ts_abc123",
            },
          ],
        },
      ],
    })
    const message = out.messages[0]
    if (message?.role !== "assistant") throw new Error("expected assistant turn")
    const calls = message?.tool_calls
    expect(calls).toHaveLength(1)
    const wire = JSON.parse(
      new TextDecoder().decode(signForeignToolCalls(new TextEncoder().encode(JSON.stringify(out)))),
    )
    expect(wire.messages[0].tool_calls[0].extra_content.google.thought_signature).toBe("ts_abc123")
    expect(JSON.stringify(out)).toContain("ts_abc123")
  })

  test("openai-responses→openai-chat carries a Gemini-issued thought_signature through", () => {
    const out = openAiResponsesToOpenAiChatRequest({
      model: "gpt-6.1-sol",
      input: [
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: JSON.stringify({ city: "Berlin" }),
          thought_signature: "ts_def456",
        },
      ],
    })
    const message = out.messages[0]
    if (message?.role !== "assistant") throw new Error("expected assistant turn")
    const calls = message?.tool_calls
    expect(calls).toHaveLength(1)
    const wire = JSON.parse(
      new TextDecoder().decode(signForeignToolCalls(new TextEncoder().encode(JSON.stringify(out)))),
    )
    expect(wire.messages[0].tool_calls[0].extra_content.google.thought_signature).toBe("ts_def456")
    expect(JSON.stringify(out)).toContain("ts_def456")
  })

  test("tool calls without a signature stay unsigned on both hops", () => {
    const anthropic = anthropicToOpenAiChatRequest({
      model: "claude-opus-4-6",
      max_tokens: 100,
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_1",
              name: "get_weather",
              input: { city: "Berlin" },
            },
          ],
        },
      ],
    })
    const responses = openAiResponsesToOpenAiChatRequest({
      model: "gpt-6.1-sol",
      input: [
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: JSON.stringify({ city: "Berlin" }),
        },
      ],
    })
    for (const out of [anthropic, responses]) {
      const message = out.messages[0]
      if (message?.role !== "assistant") throw new Error("expected assistant turn")
      expect(message.tool_calls).toHaveLength(1)
      expect(message.tool_calls?.[0]?.extra_content).toBeUndefined()
      // Absent stays absent on the wire: no `undefined` member, no null, no minted value.
      expect(JSON.stringify(out)).not.toContain("thought_signature")
      const wire = JSON.parse(
        new TextDecoder().decode(
          signForeignToolCalls(new TextEncoder().encode(JSON.stringify(out))),
        ),
      )
      expect(wire.messages[0].tool_calls[0].extra_content.google.thought_signature).toBe(
        "skip_thought_signature_validator",
      )
    }
  })
})

describe("gemini limits and listing", () => {
  test("a limit is the model's, not the key's", () => {
    expect(gemini?.rateLimitsPerModel?.("gemini-3.8-flash")).toBe(true)
  })

  test("the listing sends no query parameter and drops the resource prefix", () => {
    expect(gemini?.modelListing).toBe(geminiModelListing)
    expect(geminiModelListing.query(null)).toEqual({})
    const body = { data: [{ id: "models/gemini-3.8-flash" }, { id: "gemini-3.6-flash" }] }
    expect(geminiModelListing.read(body)?.map(({ id }) => id)).toEqual([
      "gemini-3.8-flash",
      "gemini-3.6-flash",
    ])
    expect(geminiModelListing.read({ models: [] })).toBeNull()
  })
})
