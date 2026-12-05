import { describe, expect, test } from "bun:test"
import { createLogger } from "../../../src/logging/logger"
import { createBalanceReadTask } from "../../../src/scheduler"
import type { RoutableAccount } from "../../../src/services/dataplane"
import { routableStandIn } from "../../../src/services/dataplane"
import { type BalanceReadOutcome, readBalance } from "../../../src/services/models"
import { accountRow } from "../../support/account-row"
import { silentLogger } from "./fixtures"

/** The balance sweep's loop: bounds, rotation, abort, and what a run reports. The read is handed in. */

const NOW = new Date("2026-12-05T12:00:00.000Z")
const INTERVAL = 30 * 60_000

function deepseek(id: string, status: RoutableAccount["snapshot"]["status"] = "active") {
  const row = accountRow({
    id,
    label: id,
    provider: "deepseek",
    status,
    baseUrl: null,
    authMaterial: `key-${id}`,
  })
  return routableStandIn(row, { id, provider: "deepseek", baseUrl: null })
}

function task(
  accounts: readonly RoutableAccount[] | (() => readonly RoutableAccount[]),
  read: (account: RoutableAccount, signal: AbortSignal) => Promise<BalanceReadOutcome>,
  options: { batchSize?: number; stamps?: ReadonlyMap<string, Date> } = {},
) {
  return createBalanceReadTask({
    accounts: typeof accounts === "function" ? accounts : () => accounts,
    read,
    balances: { lastFetchedAt: async () => options.stamps ?? new Map() },
    intervalMs: INTERVAL,
    batchSize: options.batchSize ?? 10,
  })
}

const tick = (
  run: ReturnType<typeof task>,
  at: Date = NOW,
  signal = new AbortController().signal,
  logger = silentLogger(),
) => run.run({ now: at, signal, logger })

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

  test("more due than one batch holds is a backlog, not a failure: the batch is the bound", async () => {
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
    expect(result).toEqual({ outcome: "success", itemsProcessed: 2 })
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

describe("the balance sweep, live state and secrets", () => {
  test("an account disabled while an earlier read is in flight is not read", async () => {
    let fleet = [deepseek("a"), deepseek("b")]
    const asked: string[] = []
    await tick(
      task(
        () => fleet,
        async (account) => {
          asked.push(account.id)
          fleet = [deepseek("a"), deepseek("b", "disabled")]
          return { kind: "read" }
        },
      ),
    )
    expect(asked).toEqual(["a"])
  })

  test("the read is handed the account as it is now, with its current credential", async () => {
    let fleet = [deepseek("a")]
    const seen: (string | null)[] = []
    const run = task(
      () => fleet,
      async (account) => {
        seen.push(account.authMaterial)
        return { kind: "read" }
      },
    )
    fleet = [{ ...deepseek("a"), authMaterial: "rotated" }]
    await tick(run)
    expect(seen).toEqual(["rotated"])
  })

  test("an exception's text never reaches the log line", async () => {
    const MARKER = "synthetic-marker-91bc"
    const lines: string[] = []
    const logger = createLogger({ level: "debug", write: (line) => lines.push(line) })
    const run = task([deepseek("a")], (account, signal) =>
      readBalance(
        {
          cipher: { decrypt: (envelope: string) => envelope },
          timeoutMs: 5_000,
          fetch: async () =>
            new Response(
              JSON.stringify({ balance_infos: [{ currency: "USD", total_balance: "1" }] }),
              {
                headers: { "content-type": "application/json" },
              },
            ),
          balances: {
            replaceSnapshot: async () => {
              throw new Error(`duplicate key ${MARKER}`)
            },
          },
          now: () => NOW,
        },
        account,
        signal,
      ),
    )
    await tick(run, NOW, new AbortController().signal, logger)
    expect(lines.join("\n")).toContain("balance:read-error")
    expect(lines.join("\n")).not.toContain(MARKER)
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
          stamps: new Map([
            ["fresh", new Date(NOW.getTime() - 60_000)],
            ["old", new Date(NOW.getTime() - INTERVAL)],
          ]),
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
