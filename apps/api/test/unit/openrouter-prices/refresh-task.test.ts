import { describe, expect, test } from "bun:test"
import type { OpenRouterModelPriceInput } from "@multi-ai-router/db"
import { createLogger } from "../../../src/logging/logger"
import { createOpenRouterPriceRefreshTask } from "../../../src/scheduler/tasks/openrouter-price-refresh"
import {
  fetchOpenRouterPrices,
  type OpenRouterPriceRead,
} from "../../../src/services/openrouter-prices"

const ROWS: OpenRouterModelPriceInput[] = [
  { modelId: "anthropic/claude-opus-5.5", promptPerMtok: 4, completionPerMtok: 20 },
]

function context() {
  const lines: string[] = []
  const logger = createLogger({ level: "info", write: (line) => lines.push(line) })
  return {
    lines,
    ctx: { now: new Date("2026-12-11T00:00:00Z"), logger, signal: new AbortController().signal },
  }
}

function task(fetchPrices: () => Promise<OpenRouterPriceRead>) {
  const written: { rows: readonly OpenRouterModelPriceInput[]; at: Date }[] = []
  const created = createOpenRouterPriceRefreshTask({
    fetchPrices,
    prices: {
      replaceAll: async (rows, at) => {
        written.push({ rows, at })
        return rows.length
      },
    },
    intervalMs: 12 * 3_600_000,
  })
  return { created, written }
}

describe("openrouter_price_refresh", () => {
  test("a read replaces the stored list, stamped with the tick's clock", async () => {
    const { created, written } = task(async () => ({ rows: ROWS, unreadable: [] }))
    const { ctx } = context()
    expect(created.name).toBe("openrouter_price_refresh")
    expect(created.intervalMs).toBe(43_200_000)
    expect(await created.run(ctx)).toEqual({ outcome: "success", itemsProcessed: 1 })
    expect(written).toEqual([{ rows: ROWS, at: ctx.now }])
  })

  test("a failed read writes nothing, keeps the last list, and says why", async () => {
    const { created, written } = task(async () => {
      throw new Error("OpenRouter's model listing answered 503")
    })
    const { ctx, lines } = context()
    const outcome = await created.run(ctx)
    expect(outcome.outcome).toBe("failed")
    expect(outcome.error).toContain("503")
    expect(written).toHaveLength(0)
    expect(lines.join("\n")).toContain("the last prices are kept")
  })
})

describe("prices nobody can read", () => {
  const warnings = (lines: readonly string[]) => lines.filter((line) => line.includes("unreadable"))

  test("are said once, not every hour, and again when they are others", async () => {
    let unreadable = ["a/b", "c/d"]
    const { created, written } = task(async () => ({ rows: ROWS, unreadable }))
    const { ctx, lines } = context()
    for (let tick = 0; tick < 3; tick++)
      expect(await created.run(ctx)).toEqual({ outcome: "success", itemsProcessed: 1 })
    expect(warnings(lines)).toHaveLength(1)
    expect(warnings(lines)[0]).toContain('"level":"warn"')
    expect(warnings(lines)[0]).toContain("a/b")
    // The rest of the list is good and is installed.
    expect(written).toHaveLength(3)

    unreadable = ["e/f"]
    await created.run(ctx)
    expect(warnings(lines)).toHaveLength(2)
    unreadable = []
    await created.run(ctx)
    expect(warnings(lines)).toHaveLength(2)
  })

  test("a listing full of them is one bounded line", async () => {
    const unreadable = Array.from({ length: 5_000 }, (_, i) => `vendor/model-${i}`)
    const { created } = task(async () => ({ rows: ROWS, unreadable }))
    const { ctx, lines } = context()
    await created.run(ctx)
    expect(warnings(lines)[0]?.length).toBeLessThan(600)
    expect(warnings(lines)[0]).toContain("5000")
  })
})

describe("fetchOpenRouterPrices", () => {
  const deps = (respond: () => Response) => ({
    fetch: async (url: string, init: RequestInit) => {
      expect(url).toBe("https://openrouter.ai/api/v1/models")
      // Public endpoint: the router sends no credential.
      expect(new Headers(init.headers).has("authorization")).toBe(false)
      return respond()
    },
    timeoutMs: 1_000,
    maxResponseBytes: 1_048_576,
  })
  const signal = new AbortController().signal

  test("reads the listing", async () => {
    const body = { data: [{ id: "a/b", pricing: { prompt: "0.000001", completion: "0.000002" } }] }
    expect(
      await fetchOpenRouterPrices(
        deps(() => Response.json(body)),
        signal,
      ),
    ).toEqual({
      rows: [{ modelId: "a/b", promptPerMtok: 1, completionPerMtok: 2 }],
      unreadable: [],
    })
  })

  test.each([
    ["a non-2xx", () => new Response("down", { status: 503 })],
    ["an empty listing", () => Response.json({ data: [] })],
    ["a non-listing", () => Response.json({ error: "x" })],
    [
      "a listing whose prices moved to another field",
      () => Response.json({ data: [{ id: "a/b", pricing: { input: "0.000001" } }] }),
    ],
    [
      "a listing that prices nothing any more",
      () => Response.json({ data: [{ id: "a/b", pricing: { prompt: "-1", completion: "-1" } }] }),
    ],
    ["an oversized body", () => Response.json({ data: ["x".repeat(2_000_000)] })],
  ])("refuses %s rather than install it", async (_, respond) => {
    await expect(fetchOpenRouterPrices(deps(respond), signal)).rejects.toThrow()
  })
})
