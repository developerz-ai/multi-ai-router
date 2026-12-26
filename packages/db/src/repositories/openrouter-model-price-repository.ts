import { asc } from "drizzle-orm"
import type { Database } from "../client"
import {
  type OpenRouterModelPriceRow,
  openrouterModelPrices,
} from "../schema/openrouter-model-prices"

/** Repositories own SQL. The only file that knows `openrouter_model_prices` is a table. */
export interface OpenRouterModelPriceRepository {
  list(): Promise<OpenRouterModelPriceRow[]>
  /**
   * The whole price list, replaced in one transaction: a reader never sees half of one read beside
   * half of another. Returns the rows written.
   */
  replaceAll(rows: readonly OpenRouterModelPriceInput[], fetchedAt: Date): Promise<number>
}

/** No NULL: one read back is a row an older release wrote (`schema/openrouter-model-prices.ts`). */
export interface OpenRouterModelPriceInput {
  readonly modelId: string
  readonly promptPerMtok: number
  readonly completionPerMtok: number
}

export type { OpenRouterModelPriceRow }

/** Rows per insert statement: four bind parameters each, far under Postgres' 65,535. */
const INSERT_CHUNK = 1_000

export function createOpenRouterModelPriceRepository(db: Database): OpenRouterModelPriceRepository {
  return {
    list: () => db.select().from(openrouterModelPrices).orderBy(asc(openrouterModelPrices.modelId)),
    replaceAll: (rows, fetchedAt) =>
      db.transaction(async (tx) => {
        await tx.delete(openrouterModelPrices)
        for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
          const chunk = rows.slice(start, start + INSERT_CHUNK)
          await tx.insert(openrouterModelPrices).values(chunk.map((row) => ({ ...row, fetchedAt })))
        }
        return rows.length
      }),
  }
}
