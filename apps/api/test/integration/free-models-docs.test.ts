import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { FREE_MODEL_RANKING } from "../../src/services/models"

/**
 * docs/free.md tells a client which model `"model": "free"` tries first and which id to send. The
 * order and the ids live in `FREE_MODEL_RANKING`, re-ranked weekly, so the page is held to them.
 */
test("docs/free.md ranks the models, and names the ids, the router serves", () => {
  const page = readFileSync(
    fileURLToPath(new URL("../../../../docs/free.md", import.meta.url)),
    "utf8",
  )
  const rows = [...page.matchAll(/^\| (\d+) \| (\S+) \| [^|]* \| ([^|]*) \|/gm)].map(
    ([, rank, name, ids = ""]) => ({
      rank: Number(rank),
      name,
      ids: [...ids.matchAll(/`([^`]+)`/g)].map(([, id]) => id).sort(),
    }),
  )

  expect(rows).toEqual(
    FREE_MODEL_RANKING.map((row, index) => ({
      rank: index + 1,
      name: row.name,
      ids: [...new Set(Object.values(row.ids).flat())].sort(),
    })),
  )
})
