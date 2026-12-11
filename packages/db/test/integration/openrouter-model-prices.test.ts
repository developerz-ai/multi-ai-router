import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createDatabase, type DatabaseHandle } from "../../src/client"
import { defaultMigrationsFolder, runMigrations } from "../../src/migrate"
import {
  createOpenRouterModelPriceRepository,
  type OpenRouterModelPriceRepository,
} from "../../src/repositories/openrouter-model-price-repository"

/** OpenRouter's listed prices: replaced whole per read, unknown kept as NULL, exact to 9 decimals. */

const url = process.env.DATABASE_URL ?? ""
let handle: DatabaseHandle | undefined
let repo: OpenRouterModelPriceRepository
beforeAll(async () => {
  if (!url) return
  await runMigrations({ url, migrationsFolder: defaultMigrationsFolder() })
  handle = createDatabase({ url, maxConnections: 2 })
  repo = createOpenRouterModelPriceRepository(handle.db)
})
afterAll(async () => {
  if (handle) await repo.replaceAll([], new Date())
  await handle?.close()
})

describe.skipIf(!url)("openrouter model prices", () => {
  test("a read replaces the previous one whole: a model no longer listed leaves", async () => {
    const first = new Date("2026-12-11T00:00:00Z")
    await repo.replaceAll(
      [
        { modelId: "anthropic/claude-opus-5.5", promptPerMtok: 4, completionPerMtok: 20 },
        { modelId: "retired/model", promptPerMtok: 1, completionPerMtok: 1 },
      ],
      first,
    )
    const second = new Date("2026-12-11T12:00:00Z")
    const written = await repo.replaceAll(
      [
        { modelId: "anthropic/claude-opus-5.5", promptPerMtok: 0.000123456, completionPerMtok: 20 },
        { modelId: "openrouter/auto", promptPerMtok: null, completionPerMtok: null },
      ],
      second,
    )
    expect(written).toBe(2)
    expect(await repo.list()).toEqual([
      {
        modelId: "anthropic/claude-opus-5.5",
        promptPerMtok: 0.000123456,
        completionPerMtok: 20,
        fetchedAt: second,
      },
      {
        modelId: "openrouter/auto",
        promptPerMtok: null,
        completionPerMtok: null,
        fetchedAt: second,
      },
    ])
  })
})
