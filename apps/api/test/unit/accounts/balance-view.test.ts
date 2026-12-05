import { describe, expect, test } from "bun:test"
import type { AccountBalanceRow } from "@multi-ai-router/db"
import { toBalanceView, withBalance } from "../../../src/services/accounts"
import type { AccountsService } from "../../../src/services/accounts/service"
import type { AccountView } from "../../../src/services/accounts/view"

/** What the console is told about a balance: three answers, never a zero nobody read. */

const NOW = new Date("2026-12-05T12:00:00.000Z")
const STALE_AFTER = 60 * 60_000

const row = (overrides: Partial<AccountBalanceRow> = {}): AccountBalanceRow => ({
  accountId: "acc-1",
  currency: "USD",
  available: 74.75,
  fetchedAt: new Date(NOW.getTime() - 5 * 60_000),
  ...overrides,
})

describe("the balance view, failures first", () => {
  test("a provider with no balance API is unsupported, whatever rows exist", () => {
    expect(toBalanceView(false, [row()], NOW, STALE_AFTER)).toEqual({ kind: "unsupported" })
  })

  test("a capable account nobody read yet is unknown, never a zero", () => {
    expect(toBalanceView(true, [], NOW, STALE_AFTER)).toEqual({ kind: "unknown" })
  })

  test("a reading older than the stale window says so", () => {
    const old = row({ fetchedAt: new Date(NOW.getTime() - STALE_AFTER - 1) })
    expect(toBalanceView(true, [old], NOW, STALE_AFTER)).toMatchObject({
      kind: "read",
      stale: true,
    })
  })
})

describe("the balance view", () => {
  test("a reading lists every currency in order, with its stamp", () => {
    const view = toBalanceView(
      true,
      [row({ currency: "USD" }), row({ currency: "CNY", available: 110 })],
      NOW,
      STALE_AFTER,
    )
    expect(view).toEqual({
      kind: "read",
      amounts: [
        { currency: "CNY", available: 110 },
        { currency: "USD", available: 74.75 },
      ],
      fetchedAt: "2026-12-05T11:55:00.000Z",
      stale: false,
    })
  })

  test("the decorator asks only for accounts whose provider can be read, in one query", async () => {
    const view = (id: string, provider: AccountView["provider"]) =>
      ({ id, provider, baseUrl: null, dialect: null }) as AccountView
    const asked: (readonly string[])[] = []
    const inner = {
      list: async () => ({
        ok: true as const,
        value: [view("ds", "deepseek"), view("claude", "anthropic-api")],
      }),
    } as unknown as AccountsService
    const decorated = withBalance(inner, {
      balances: {
        listForAccounts: async (ids) => {
          asked.push(ids)
          return [row({ accountId: "ds" })]
        },
      },
      staleAfterMs: STALE_AFTER,
      now: () => NOW,
    })

    const result = await decorated.list({})

    expect(asked).toEqual([["ds"]])
    expect(result.ok && result.value.map((account) => account.balance?.kind)).toEqual([
      "read",
      "unsupported",
    ])
  })
})
