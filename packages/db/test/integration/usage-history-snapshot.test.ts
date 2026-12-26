import { describe, expect, test } from "bun:test"
import { createDatabase } from "../../src/client"
import { createUsageRecordRepository } from "../../src/repositories/usage-repository"
import {
  historyAttempt,
  historyTerminal,
  historyUrl,
  usageHistoryFixture,
} from "./usage-history-fixture"

const fixture = usageHistoryFixture()
describe.skipIf(!historyUrl)("usage reads and writes on separate connections", () => {
  test("one repeatable-read snapshot retains totals and detail while another connection commits", async () => {
    const second = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const row = historyAttempt({ createdAt: new Date("1984-01-15T12:00:00Z") })
    try {
      const snapshot = await fixture.history().withSnapshot(async (history, raw) => {
        const before = await history.totals(fixture.window, {})
        await createUsageRecordRepository(second.db).insertBatch({
          attempts: [row],
          terminals: [historyTerminal(row)],
        })
        expect(await history.totals(fixture.window, {})).toEqual(before)
        expect(
          await raw.outcomes({ from: new Date("1984-01-15"), to: new Date("1984-01-16") }, {}),
        ).toEqual([])
        return before
      })
      expect((await fixture.history().totals(fixture.window, {})).attempts).toBe(
        snapshot.attempts + 1,
      )
    } finally {
      await second.close()
    }
  })
  test("the same batch delivered by two writers at once counts once", async () => {
    const second = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const rows = [13, 14].map((hour) =>
      historyAttempt({ createdAt: new Date(`1984-01-18T${hour}:00:00Z`) }),
    )
    const batch = { attempts: rows, terminals: [] }
    try {
      const results = await Promise.all([
        createUsageRecordRepository(second.db).insertBatch(batch),
        fixture.usage().insertBatch({ ...batch, attempts: rows.toReversed() }),
      ])
      expect(results.reduce((sum, result) => sum + result.insertedAttempts, 0)).toBe(2)
      const day = { from: new Date("1984-01-18"), to: new Date("1984-01-19") }
      expect((await fixture.history().totals(day, {})).attempts).toBe(2)
    } finally {
      await second.close()
    }
  })
})
