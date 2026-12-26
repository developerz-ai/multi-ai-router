import { describe, expect, spyOn, test } from "bun:test"
import { MODEL_NAME_MAX_BYTES } from "../../../src/services/dataplane"
import { billingRuleFor } from "../../../src/services/dataplane/billing-rule"
import { NAMES_MAX, TOOLS_MAX_BYTES } from "../../../src/services/dataplane/body/named-models"
import type { BilledAccount } from "../../../src/services/routing"

/**
 * What one request can make the rule do. A router key sends the names, and every request shares the
 * event loop they are judged on, so the work is counted here: how often the patterns are asked, and
 * how long a name they are asked about.
 */

const OPENROUTER: BilledAccount = {
  provider: "openrouter",
  billing: "metered",
  routingVariants: [":floor"],
}
const GATEWAY: BilledAccount = { ...OPENROUTER, provider: "kilo" }
const SUBSCRIPTION: BilledAccount = { ...GATEWAY, billing: "subscription" }

function ruled(body?: object) {
  const asked: string[] = []
  const rule = billingRuleFor(
    {
      subscriptionOnly: (model) => {
        asked.push(model)
        return model.startsWith("openai/")
      },
    },
    null,
    body === undefined ? {} : { body: new TextEncoder().encode(JSON.stringify(body)) },
  )
  return { asked, judge: (account: BilledAccount, model = "a/b") => rule?.(account, model) ?? null }
}

const HOSTILE = "a/".repeat(8_000)

describe("the names a request brings", () => {
  test("are judged once, however many accounts may bill for them", () => {
    const { asked, judge } = ruled({ model: "a/b", models: ["c/d", "e/f"] })
    for (let i = 0; i < 3; i++) {
      expect(judge(OPENROUTER)).toBeNull()
      expect(judge(GATEWAY)).toBeNull()
    }
    expect(asked.filter((model) => model === "c/d")).toHaveLength(1)
    expect(asked.filter((model) => model === "e/f")).toHaveLength(1)
  })

  test("a refused one refuses every account that bills by the token, and no other", () => {
    const { judge } = ruled({ model: "a/b", models: ["c/d", "openai/gpt-6-luna"] })
    for (const account of [OPENROUTER, GATEWAY, OPENROUTER])
      expect(judge(account)).toContain("openai/gpt-6-luna")
    expect(judge(SUBSCRIPTION)).toBeNull()
  })

  test.each([
    ["one name too long to be a model", { models: [HOSTILE] }],
    ["one name one byte too long", { models: ["m".repeat(MODEL_NAME_MAX_BYTES + 1)] }],
    ["more names than are read", { models: Array.from({ length: NAMES_MAX + 1 }, () => "a/b") }],
    ["a list nobody should parse", { models: Array.from({ length: 200_000 }, () => "a/b") }],
    [
      "more server tools than are read",
      {
        tools: Array.from({ length: 5_000 }, () => ({
          type: "openrouter:advisor",
          parameters: { model: "a/b" },
        })),
      },
    ],
  ])("%s: not billed by the token, and never asked about", (_name, part) => {
    const { asked, judge } = ruled({ model: "own", ...part })
    for (const account of [OPENROUTER, GATEWAY, OPENROUTER, GATEWAY]) {
      const refusal = judge(account, "own")
      expect(refusal).not.toBeNull()
      // The refusal is an error message and a log line: it does not carry the name back.
      expect(refusal?.length).toBeLessThan(400)
    }
    expect(judge(SUBSCRIPTION, "own")).toBeNull()
    expect(asked.filter((model) => model !== "own").length).toBeLessThanOrEqual(NAMES_MAX)
    expect(Math.max(...asked.map((model) => model.length))).toBeLessThanOrEqual(
      MODEL_NAME_MAX_BYTES,
    )
  })

  test("a `models` longer than the names that are read is not parsed to find that out", () => {
    const { judge } = ruled({ models: Array.from({ length: 200_000 }, () => "a/b") })
    const parse = spyOn(JSON, "parse")
    try {
      expect(judge(OPENROUTER)).not.toBeNull()
      const longest = Math.max(0, ...parse.mock.calls.map(([text]) => text.length))
      expect(longest).toBeLessThanOrEqual(NAMES_MAX * MODEL_NAME_MAX_BYTES)
    } finally {
      parse.mockRestore()
    }
  })

  describe("the tools array", () => {
    /** What a coding agent sends: a function per tool, each with a schema of some kilobytes. */
    const functions = (count: number, bytes: number) =>
      Array.from({ length: count }, (_, i) => ({
        type: "function",
        function: { name: `tool_${i}`, description: "d".repeat(bytes), parameters: {} },
      }))
    const advisor = { type: "openrouter:advisor", parameters: { model: "openai/gpt-6-luna" } }
    const said = [{ role: "user", content: "what is openrouter:advisor?" }]
    /** The longest text the body reader decoded, by whichever way it did. */
    const longestRead = (act: () => void) => {
      const parse = spyOn(JSON, "parse")
      const decode = spyOn(TextDecoder.prototype, "decode")
      try {
        act()
        return Math.max(
          0,
          ...parse.mock.calls.map(([text]) => text.length),
          ...decode.mock.calls.map(([bytes]) => bytes?.byteLength ?? 0),
        )
      } finally {
        parse.mockRestore()
        decode.mockRestore()
      }
    }

    test("too long to read and holding an OpenRouter tool: passed over without decoding it", () => {
      const { judge } = ruled({ model: "a/b", tools: [...functions(2_000, 4_000), advisor] })
      const read = longestRead(() => {
        for (const account of [OPENROUTER, GATEWAY]) expect(judge(account)).toContain("tools")
        expect(judge(SUBSCRIPTION)).toBeNull()
      })
      expect(read).toBeLessThanOrEqual(TOOLS_MAX_BYTES)
    })

    test("sixty function tools with long schemas are nobody's business, whatever is said of OpenRouter", () => {
      for (const bytes of [4_000, 40_000]) {
        const { asked, judge } = ruled({
          model: "a/b",
          messages: said,
          tools: functions(60, bytes),
        })
        const read = longestRead(() => {
          expect(judge(OPENROUTER)).toBeNull()
          expect(judge(GATEWAY)).toBeNull()
        })
        expect(asked).toEqual(["a/b", "a/b"])
        // Not even decoded, only the body's own keys: no tool of theirs is one of OpenRouter's.
        expect(read).toBeLessThan(100)
      }
    })

    test("sixty of them beside an OpenRouter tool are read, and its model is judged", () => {
      const { judge } = ruled({ model: "a/b", tools: [...functions(60, 4_000), advisor] })
      expect(judge(OPENROUTER)).toContain("openai/gpt-6-luna")
    })
  })

  test("a preset is seen without being read", () => {
    const { judge } = ruled({ model: "a/b", preset: "p".repeat(2_000_000) })
    const decode = spyOn(TextDecoder.prototype, "decode")
    try {
      expect(judge(OPENROUTER)).toContain("preset")
      expect(judge(GATEWAY)).toBeNull()
      const longest = Math.max(0, ...decode.mock.calls.map(([bytes]) => bytes?.byteLength ?? 0))
      expect(longest).toBeLessThan(100)
    } finally {
      decode.mockRestore()
    }
  })

  test("as many as are read, each as long as a model may be, are judged", () => {
    const { asked, judge } = ruled({
      models: Array.from({ length: NAMES_MAX }, (_, i) => `a/${i}`),
    })
    expect(judge(OPENROUTER)).toBeNull()
    expect(asked).toHaveLength(NAMES_MAX + 1)
    expect(ruled({ models: ["m".repeat(MODEL_NAME_MAX_BYTES)] }).judge(OPENROUTER)).toBeNull()
  })
})

test("a model id from a path has no body to bound it: too long, it is not asked about", () => {
  const { asked, judge } = ruled()
  expect(judge(OPENROUTER, HOSTILE)).toContain(`${MODEL_NAME_MAX_BYTES} bytes`)
  expect(judge(SUBSCRIPTION, HOSTILE)).toBeNull()
  expect(asked).toEqual([])
})
