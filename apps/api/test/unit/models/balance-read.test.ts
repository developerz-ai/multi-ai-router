import { describe, expect, test } from "bun:test"
import type { AccountBalanceAmount, AccountRow } from "@multi-ai-router/db"
import { routableStandIn } from "../../../src/services/dataplane"
import { type BalanceReadDeps, isBalanceReadable, readBalance } from "../../../src/services/models"
import { accountRow } from "../../support/account-row"

/**
 * One Account's balance read, against a stubbed upstream and an in-memory snapshot store. The
 * properties that matter are the negative ones: a failed read writes nothing, and no key leaks.
 */

const NOW = new Date("2026-12-05T12:00:00.000Z")
const KEY = "sk-test-balance-read"

function routable(overrides: Partial<AccountRow> = {}) {
  const row = accountRow({
    id: "acc-1",
    label: "acc-1",
    provider: "deepseek",
    status: "active",
    authMaterial: KEY,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    ...overrides,
  })
  return routableStandIn(row, {
    id: row.id,
    provider: row.provider,
    baseUrl: row.baseUrl,
    dialect: row.dialect,
    modelAliases: row.modelAliases,
  })
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function harness(answer: (request: Request) => Promise<Response>) {
  const seen: Request[] = []
  const written: { accountId: string; amounts: readonly AccountBalanceAmount[]; at: Date }[] = []
  const deps: BalanceReadDeps = {
    cipher: { decrypt: (envelope: string) => envelope },
    timeoutMs: 5_000,
    fetch: async (request) => {
      seen.push(request)
      return answer(request)
    },
    balances: {
      replaceSnapshot: async (accountId, amounts, at) => {
        written.push({ accountId, amounts, at })
        return true
      },
    },
    now: () => NOW,
  }
  return { deps, seen, written }
}

const BALANCE = {
  is_available: true,
  balance_infos: [
    {
      currency: "CNY",
      total_balance: "110.00",
      granted_balance: "10.00",
      topped_up_balance: "100.00",
    },
  ],
}

describe("reading a balance, failures first", () => {
  test("a reshaped answer is a failed read, and writes nothing", async () => {
    const { deps, written } = harness(async () => json({ balance: 5 }))
    expect(await readBalance(deps, routable())).toEqual({
      kind: "failed",
      reason: "balance:unreadable",
    })
    expect(written).toEqual([])
  })

  test("a failure reason never carries the key, even when the upstream echoes it", async () => {
    const { deps } = harness(async () => json({ error: { message: `bad key ${KEY}` } }, 500))
    const outcome = await readBalance(deps, routable())
    expect(outcome.kind).toBe("failed")
    expect(JSON.stringify(outcome)).not.toContain(KEY)
  })

  test("a store that throws is one fixed reason code, never the exception's text", async () => {
    const MARKER = "synthetic-marker-7f3a"
    const { deps } = harness(async () => json(BALANCE))
    const throwing: BalanceReadDeps = {
      ...deps,
      balances: {
        replaceSnapshot: async () => {
          throw new Error(`insert failed: params ${MARKER} ${KEY}`)
        },
      },
    }
    const outcome = await readBalance(throwing, routable())
    expect(outcome).toEqual({ kind: "failed", reason: "balance:read-error" })
    expect(JSON.stringify(outcome)).not.toContain(MARKER)
  })

  test("a read whose sweep was aborted mid-flight writes nothing", async () => {
    const controller = new AbortController()
    const { deps, written } = harness(async () => {
      controller.abort()
      return json(BALANCE)
    })
    const outcome = await readBalance(deps, routable(), controller.signal)
    expect(outcome.kind).not.toBe("read")
    expect(written).toEqual([])
  })

  test("the snapshot is stamped when the request starts, not when the answer lands", async () => {
    let clock = NOW.getTime()
    const { deps, written } = harness(async () => {
      clock += 60_000
      return json(BALANCE)
    })
    await readBalance({ ...deps, now: () => new Date(clock) }, routable())
    expect(written[0]?.at).toEqual(NOW)
  })

  test("a transport failure is a failed read, never a throw", async () => {
    const { deps } = harness(async () => {
      throw new Error("connect ECONNREFUSED")
    })
    expect((await readBalance(deps, routable())).kind).toBe("failed")
  })

  test("a DeepSeek answer naming no currency stores nothing", async () => {
    const { deps, written } = harness(async () => json({ is_available: true, balance_infos: [] }))
    expect(await readBalance(deps, routable())).toEqual({
      kind: "skipped",
      reason: "balance:none-stated",
    })
    expect(written).toEqual([])
  })

  test("a provider with no balance API is never asked, nor is a moved endpoint", async () => {
    const { deps, seen } = harness(async () => json(BALANCE))
    expect((await readBalance(deps, routable({ provider: "anthropic-api" }))).kind).toBe("skipped")
    expect((await readBalance(deps, routable({ baseUrl: "https://proxy.example/v1" }))).kind).toBe(
      "skipped",
    )
    expect(seen).toHaveLength(0)
  })

  test("an account holding no credential is not read", () => {
    expect(isBalanceReadable(routable({ authMaterial: null }))).toBe(false)
  })

  test("a disabled or dead-key account is not read; an exhausted one is", () => {
    expect(isBalanceReadable(routable({ status: "disabled" }))).toBe(false)
    expect(isBalanceReadable(routable({ status: "needs_reauth" }))).toBe(false)
    expect(isBalanceReadable(routable({ status: "exhausted" }))).toBe(true)
    expect(isBalanceReadable(routable({ provider: "zai" }))).toBe(false)
  })
})

describe("reading a balance", () => {
  test("a DeepSeek balance lands as one snapshot per currency, stamped with the read", async () => {
    const { deps, seen, written } = harness(async () => json(BALANCE))

    expect(await readBalance(deps, routable())).toEqual({ kind: "read" })

    expect(seen[0]?.url).toBe("https://api.deepseek.com/user/balance")
    expect(seen[0]?.method).toBe("GET")
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`)
    expect(written).toEqual([
      { accountId: "acc-1", amounts: [{ currency: "CNY", available: 110 }], at: NOW },
    ])
  })

  test("the documented base as an override still reads its own host", async () => {
    const { deps, seen } = harness(async () => json(BALANCE))
    const account = routable({ baseUrl: "https://api.deepseek.com/v1" })
    expect(await readBalance(deps, account)).toEqual({ kind: "read" })
    expect(seen[0]?.url).toBe("https://api.deepseek.com/user/balance")
  })
})
