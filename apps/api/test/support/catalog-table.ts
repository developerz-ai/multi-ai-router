import type { AccountCatalogAge, ModelCatalogRow } from "@multi-ai-router/db"
import type { ModelCatalogStoreDeps } from "../../src/services/models/store"

/**
 * The warm model catalog's two reads over a table a test holds whole. `read` runs once per refresh,
 * as the ages query does, so a test counts, fails or delays it there.
 */
export function catalogTable(
  read: () => Promise<readonly ModelCatalogRow[]>,
): Pick<ModelCatalogStoreDeps, "ages" | "load"> {
  let table: readonly ModelCatalogRow[] = []
  return {
    ages: async () => {
      table = await read()
      const ages = new Map<string, AccountCatalogAge>()
      for (const { accountId, refreshedAt } of table)
        ages.set(accountId, { accountId, refreshedAt })
      return [...ages.values()]
    },
    load: async (accountId) => table.filter((row) => row.accountId === accountId),
  }
}
