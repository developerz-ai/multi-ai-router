import { describe, expect, test } from "bun:test"
import { listUpstreamModels } from "../../../src/services/models"
import { dedupe, listingSchema, toEntry } from "../../../src/services/models/listing-parse"
import { accountRow } from "../../support/account-row"

/**
 * Thinking modes from Anthropic's `GET /v1/models`: `ModelInfo.capabilities.thinking` and
 * `.effort`, shaped as @anthropic-ai/sdk 0.131.0 `resources/models.d.ts` declares them. Pure — the
 * stock parse on a fixture body, no fetch.
 */

function read(body: unknown) {
  const parsed = listingSchema.safeParse(body)
  if (!parsed.success) throw new Error(`listing refused: ${parsed.error.message}`)
  return dedupe(parsed.data.data.map(toEntry))
}

const supported = { supported: true }
const unsupported = { supported: false }

/** A full `ModelCapabilities`, every key present as the SDK says it always is. */
function capabilities(overrides: Record<string, unknown> = {}) {
  return {
    batch: supported,
    citations: supported,
    code_execution: supported,
    context_management: {
      supported: true,
      clear_thinking_20251015: supported,
      clear_tool_uses_20250919: supported,
      compact_20260112: null,
    },
    effort: {
      supported: true,
      low: supported,
      medium: supported,
      high: supported,
      xhigh: supported,
      max: supported,
    },
    image_input: supported,
    pdf_input: supported,
    structured_outputs: supported,
    thinking: { supported: true, types: { adaptive: supported, enabled: supported } },
    ...overrides,
  }
}

function model(id: string, caps: unknown) {
  return {
    type: "model",
    id,
    display_name: id,
    created_at: "2026-05-01T00:00:00Z",
    capabilities: caps,
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
  }
}

/** `created_at` of every row above. */
const CREATED_AT = Date.parse("2026-05-01T00:00:00Z") / 1_000

describe("a malformed capabilities block costs the reasoning fact, never the row", () => {
  test.each([
    ["capabilities is a string", "all"],
    ["thinking is a boolean", capabilities({ thinking: true })],
    ["thinking.supported is a string", capabilities({ thinking: { supported: "yes" } })],
    ["capabilities is an array", [{ thinking: supported }]],
  ])("%s: the row keeps its id and sizes, and states no reasoning", (_label, caps) => {
    const [entry] = read({ data: [model("claude-x", caps)], has_more: false })

    expect(entry).toEqual({
      id: "claude-x",
      contextTokens: 1_000_000,
      maxOutputTokens: 128_000,
      listedAt: CREATED_AT,
    })
  })

  test("a malformed effort block keeps thinking, drops only the levels", () => {
    const [entry] = read({
      data: [model("claude-x", capabilities({ effort: { supported: "yes", low: supported } }))],
    })

    expect(entry?.reasoning).toEqual({ supported: true })
  })

  test("one malformed level drops that level only", () => {
    const effort = { supported: true, low: "yes", medium: supported, high: supported, max: 1 }
    const [entry] = read({ data: [model("claude-x", capabilities({ effort }))] })

    expect(entry?.reasoning).toEqual({ supported: true, effort: ["medium", "high"] })
  })
})

describe("absent capabilities state no reasoning", () => {
  test.each([
    ["null (the SDK's `ModelCapabilities | null`)", null],
    ["missing", undefined],
    ["without a thinking block", { batch: supported }],
  ])("capabilities %s: no reasoning field", (_label, caps) => {
    const [entry] = read({ data: [model("claude-x", caps)] })

    expect(entry).not.toHaveProperty("reasoning")
  })

  test("a non-Anthropic listing with no capabilities reads as before", () => {
    expect(read({ data: [{ id: "glm-4.6", object: "model" }] })).toEqual([
      { id: "glm-4.6", contextTokens: null, maxOutputTokens: null },
    ])
  })
})

describe("Anthropic's stated thinking modes", () => {
  test("thinking with every effort level: supported, levels in Anthropic's order", () => {
    const [entry] = read({ data: [model("claude-opus-5", capabilities())], has_more: false })

    expect(entry).toEqual({
      id: "claude-opus-5",
      contextTokens: 1_000_000,
      maxOutputTokens: 128_000,
      listedAt: CREATED_AT,
      reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh", "max"] },
    })
  })

  test("only the levels marked supported are named; a null xhigh is not one", () => {
    const effort = {
      supported: true,
      low: supported,
      medium: supported,
      high: supported,
      xhigh: null,
      max: unsupported,
    }
    const [entry] = read({ data: [model("claude-sonnet-5", capabilities({ effort }))] })

    expect(entry?.reasoning).toEqual({ supported: true, effort: ["low", "medium", "high"] })
  })

  test("thinking without effort support states no levels", () => {
    const effort = {
      supported: false,
      low: unsupported,
      medium: unsupported,
      high: unsupported,
      xhigh: null,
      max: unsupported,
    }
    const [entry] = read({ data: [model("claude-haiku-4-5", capabilities({ effort }))] })

    expect(entry?.reasoning).toEqual({ supported: true })
  })

  test("a model that states it does not think is published as stated", () => {
    const caps = capabilities({
      thinking: { supported: false, types: { adaptive: unsupported, enabled: unsupported } },
    })
    const [entry] = read({ data: [model("claude-3-haiku", caps)] })

    expect(entry?.reasoning).toEqual({ supported: false })
  })

  test("has_more still carries beside the capabilities", () => {
    const parsed = listingSchema.parse({
      data: [model("claude-x", capabilities())],
      has_more: true,
    })

    expect(parsed.has_more).toBe(true)
  })
})

describe("an anthropic-api account's listing carries the thinking modes to the catalog", () => {
  test("GET /v1/models: sizes and reasoning on the same entry, as opencode-go's are", async () => {
    const asked: string[] = []
    const result = await listUpstreamModels(
      {
        cipher: { decrypt: (envelope: string) => envelope },
        timeoutMs: 5_000,
        fetch: async (input?: unknown) => {
          asked.push(String(input instanceof Request ? input.url : input))
          return Response.json({
            data: [model("claude-opus-5", capabilities()), model("claude-legacy", null)],
            has_more: false,
          })
        },
      },
      accountRow({ provider: "anthropic-api", authMaterial: "plaintext-key", billing: "metered" }),
    )
    if (!result.ok) throw new Error(result.message)

    expect(asked[0]).toBe("https://api.anthropic.com/v1/models?limit=1000")
    expect(result.entries).toEqual([
      {
        id: "claude-legacy",
        contextTokens: 1_000_000,
        maxOutputTokens: 128_000,
        listedAt: CREATED_AT,
      },
      {
        id: "claude-opus-5",
        contextTokens: 1_000_000,
        maxOutputTokens: 128_000,
        listedAt: CREATED_AT,
        reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh", "max"] },
      },
    ])
  })
})

describe("levels stated as flat fields on the row", () => {
  // Rows as `GET https://api.refuseless.com/v1/models` answered on 2026-12-30, trimmed.
  test("`reasoning_efforts` are the levels, `off` is the switch, `reasoning_default` the default", () => {
    const listed = read({
      data: [
        {
          id: "deepseek-v4.1-flash-1214",
          context_length: 1_048_576,
          max_output_tokens: 131_072,
          reasoning_efforts: ["off", "low", "medium", "high", "xhigh", "max"],
          reasoning_default: "low",
        },
        {
          id: "glm-5.4-abliterated",
          reasoning_efforts: ["low", "high", "max"],
          reasoning_default: "high",
        },
      ],
    })

    expect(listed).toEqual([
      {
        id: "deepseek-v4.1-flash-1214",
        contextTokens: 1_048_576,
        maxOutputTokens: 131_072,
        reasoning: {
          supported: true,
          toggle: true,
          effort: ["low", "medium", "high", "xhigh", "max"],
          default: "low",
        },
      },
      {
        id: "glm-5.4-abliterated",
        contextTokens: null,
        maxOutputTokens: null,
        reasoning: { supported: true, effort: ["low", "high", "max"], default: "high" },
      },
    ])
  })

  test.each([
    ["a string", "high"],
    ["null", null],
    ["a list with a number", ["low", 3]],
  ])("`reasoning_efforts` as %s: the row stays, without reasoning", (_label, efforts) => {
    const [entry] = read({ data: [{ id: "x", reasoning_efforts: efforts }] })

    expect(entry).toEqual({ id: "x", contextTokens: null, maxOutputTokens: null })
  })
})
