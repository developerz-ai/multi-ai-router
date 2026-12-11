import { describe, expect, test } from "bun:test"
import type { OpenRouterModelPriceInput } from "@multi-ai-router/db"
import { createLogger } from "../../../src/logging/logger"
import { createOpenRouterPriceRefreshTask } from "../../../src/scheduler/tasks/openrouter-price-refresh"
import { fetchOpenRouterPrices } from "../../../src/services/openrouter-prices"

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

function task(fetchPrices: () => Promise<OpenRouterModelPriceInput[]>) {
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
    const { created, written } = task(async () => ROWS)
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
    ).toEqual([{ modelId: "a/b", promptPerMtok: 1, completionPerMtok: 2 }])
  })

  test.each([
    ["a non-2xx", () => new Response("down", { status: 503 })],
    ["an empty listing", () => Response.json({ data: [] })],
    ["a non-listing", () => Response.json({ error: "x" })],
    ["an oversized body", () => Response.json({ data: ["x".repeat(2_000_000)] })],
  ])("refuses %s rather than install it", async (_, respond) => {
    await expect(fetchOpenRouterPrices(deps(respond), signal)).rejects.toThrow()
  })
})
