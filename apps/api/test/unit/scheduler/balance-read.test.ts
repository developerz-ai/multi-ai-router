import { describe, expect, test } from "bun:test"
import type { AccountBalanceRow } from "@multi-ai-router/db"
import { createBalanceReadTask } from "../../../src/scheduler"
import type { RoutableAccount } from "../../../src/services/dataplane"
import { routableStandIn } from "../../../src/services/dataplane"
import type { BalanceReadOutcome } from "../../../src/services/models"
import { accountRow } from "../../support/account-row"
import { silentLogger } from "./fixtures"

/** The balance sweep's loop: bounds, rotation, abort, and what a run reports. The read is handed in. */

const NOW = new Date("2026-12-05T12:00:00.000Z")
const INTERVAL = 30 * 60_000

function deepseek(id: string, status: RoutableAccount["snapshot"]["status"] = "active") {
  const row = accountRow({ id, label: id, provider: "deepseek", status, baseUrl: null })
  return routableStandIn(row, { id, provider: "deepseek", baseUrl: null })
}

function task(
  accounts: readonly RoutableAccount[],
  read: (account: RoutableAccount) => Promise<BalanceReadOutcome>,
  options: { batchSize?: number; rows?: readonly Partial<AccountBalanceRow>[] } = {},
) {
  return createBalanceReadTask({
    accounts: () => accounts,
    read,
    balances: { listForAccounts: async () => (options.rows ?? []) as AccountBalanceRow[] },
    intervalMs: INTERVAL,
    batchSize: options.batchSize ?? 10,
  })
}

const tick = (
  run: ReturnType<typeof task>,
  at: Date = NOW,
  signal = new AbortController().signal,
) => run.run({ now: at, signal, logger: silentLogger() })

describe("the balance sweep, failures first", () => {
  test("a failed read is a partial run, and the rest of the batch is still asked", async () => {
    const asked: string[] = []
    const result = await tick(
      task([deepseek("a"), deepseek("b")], async (account) => {
        asked.push(account.id)
        return account.id === "a" ? { kind: "failed", reason: "http-status:500" } : { kind: "read" }
      }),
    )
    expect(asked).toEqual(["a", "b"])
    expect(result).toEqual({ outcome: "partial", itemsProcessed: 1 })
  })

  test("an aborted run stops between accounts and says partial", async () => {
    const controller = new AbortController()
    const asked: string[] = []
    const run = task([deepseek("a"), deepseek("b")], async (account) => {
      asked.push(account.id)
      controller.abort()
      return { kind: "read" }
    })
    expect(await tick(run, NOW, controller.signal)).toEqual({
      outcome: "partial",
      itemsProcessed: 1,
    })
    expect(asked).toEqual(["a"])
  })

  test("more due than one batch holds is partial, and the batch is the bound", async () => {
    const asked: string[] = []
    const result = await tick(
      task(
        [deepseek("a"), deepseek("b"), deepseek("c")],
        async (account) => {
          asked.push(account.id)
          return { kind: "read" }
        },
        { batchSize: 2 },
      ),
    )
    expect(asked).toHaveLength(2)
    expect(result.outcome).toBe("partial")
  })

  test("a disabled account, and a provider with no balance API, are never asked", async () => {
    const zai = (() => {
      const row = accountRow({ id: "z", label: "z", provider: "zai", status: "active" })
      return routableStandIn(row, { id: "z", provider: "zai", baseUrl: null })
    })()
    const asked: string[] = []
    await tick(
      task([deepseek("off", "disabled"), zai], async (account) => {
        asked.push(account.id)
        return { kind: "read" }
      }),
    )
    expect(asked).toEqual([])
  })
})

describe("the balance sweep", () => {
  test("an account another replica read a moment ago is not read again", async () => {
    const asked: string[] = []
    const result = await tick(
      task(
        [deepseek("fresh"), deepseek("old")],
        async (account) => {
          asked.push(account.id)
          return { kind: "read" }
        },
        {
          rows: [
            { accountId: "fresh", fetchedAt: new Date(NOW.getTime() - 60_000) },
            { accountId: "old", fetchedAt: new Date(NOW.getTime() - INTERVAL) },
          ],
        },
      ),
    )
    expect(asked).toEqual(["old"])
    expect(result).toEqual({ outcome: "success", itemsProcessed: 1 })
  })

  test("a skipped account rotates behind the others on the next tick", async () => {
    const asked: string[] = []
    const run = task(
      [deepseek("a"), deepseek("b")],
      async (account) => {
        asked.push(account.id)
        return { kind: "skipped", reason: "balance:not-permitted" }
      },
      { batchSize: 1 },
    )
    await tick(run)
    await tick(run, new Date(NOW.getTime() + INTERVAL))
    expect(asked).toEqual(["a", "b"])
  })
})
