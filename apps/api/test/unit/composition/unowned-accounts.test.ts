/**
 * A process that never gets its Claude accounts stays ready, because it serves everything else. So
 * the number on `/metrics` and one `error` line are all that says a release went wrong there.
 */
import { expect, test } from "bun:test"
import { createUnownedAccounts } from "../../../src/composition/unowned-accounts"
import { createMetrics } from "../../../src/observability/metrics"

function process() {
  const owned = new Set<string>()
  const said: string[] = []
  const named: unknown[] = []
  let at = 0
  const accounts = createUnownedAccounts({
    ids: () => ["a", "b"],
    owned: (id) => owned.has(id),
    withinMs: 1_000,
    clock: () => at,
    logger: {
      info: (message: string) => void said.push(message),
      error: (message: string, fields?: { accountIds?: unknown }) => {
        said.push(message)
        named.push(fields?.accountIds)
      },
    } as never,
  })
  const look = (now: number) => {
    at = now
    accounts.check()
  }
  return { accounts, owned, said, named, look }
}
const STILL = "claude accounts not owned by this process; requests for them fail"

test("a hand-over is silent, and what outlasts one is said once, by name", () => {
  const p = process()
  p.look(0)
  p.look(999)
  expect(p.said).toEqual([])
  p.owned.add("b")
  p.look(1_000)
  p.look(5_000)
  expect(p.said).toEqual([STILL])
  expect(p.named).toEqual([["a"]])

  p.owned.add("a")
  p.look(6_000)
  expect(p.said).toEqual([STILL, "claude accounts owned again"])
  p.owned.clear()
  p.look(7_000)
  p.look(7_999)
  expect(p.said).toHaveLength(2)
  p.look(8_000)
  expect(p.said).toEqual([STILL, "claude accounts owned again", STILL])
})

test("the gauge is the number of accounts away, and says 0 when there are none", () => {
  const p = process()
  const metrics = createMetrics()
  const exposed = () => {
    metrics.setClaudeAccountsUnowned(p.accounts.count())
    return /^router_claude_accounts_unowned (\d+)$/m.exec(metrics.expose())?.[1]
  }
  expect(exposed()).toBe("2")
  p.owned.add("a").add("b")
  expect(exposed()).toBe("0")
})
