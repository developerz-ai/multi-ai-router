import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import type { RecheckService } from "../../../src/services/accounts"
import { operatorPatch, unparksVend } from "../../../src/services/accounts/operator-patch"
import { ok } from "../../../src/services/admin/result"
import { inferenceAccounts, withVendRecheck } from "../../../src/services/leases"
import { accountRow } from "../../support/account-row"
import { cipher } from "../dataplane/fixtures"

const AT = new Date("2026-12-06T12:00:00.000Z")
const vendRow = (overrides: Partial<AccountRow> = {}) =>
  accountRow({
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    label: "kubeez-1",
    provider: "generic-key",
    billing: "metered",
    status: "exhausted",
    authMaterial: "sealed",
    baseUrl: "https://api.kubeez.com",
    vendProfile: { service: "kubeez", authHeader: "X-API-Key", authScheme: "raw" },
    ...overrides,
  })
const llmRow = accountRow({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", provider: "zai" })

describe("Re-check now on a vend account", () => {
  test("never reaches the inference re-check (no inference probe); it clears the account", async () => {
    const innerCalls: string[] = []
    const inner: RecheckService = {
      recheck: async (accountId) => {
        innerCalls.push(accountId)
        return ok({
          accountId,
          lastCheckedAt: null,
          nextAllowedAt: AT.toISOString(),
          rechecked: true,
        })
      },
      recheckAll: async () => ok([]),
    }
    const readied: string[] = []
    const rows = [vendRow(), llmRow]
    const service = withVendRecheck(inner, {
      accounts: {
        findById: async (id) => rows.find((row) => row.id === id),
        list: async () => rows,
      },
      clear: async (id) => {
        readied.push(id)
        return true
      },
      now: () => AT,
    })

    const vend = await service.recheck(vendRow().id)
    expect(vend.ok && vend.value.clearedStatus).toBe("exhausted")
    expect(innerCalls).toEqual([])
    await service.recheck(llmRow.id)
    expect(innerCalls).toEqual([llmRow.id])

    const all = await service.recheckAll()
    expect(all.ok && all.value.map((result) => result.accountId)).toEqual([vendRow().id])
    expect(readied).toEqual([vendRow().id, vendRow().id])
  })

  test("the inference re-check's account list holds no vend account", async () => {
    const reads = inferenceAccounts({
      findById: async () => undefined,
      list: async () => [vendRow(), llmRow],
    })
    expect((await reads.list({})).map((row) => row.provider)).toEqual(["zai"])
  })
})

describe("re-keying a parked vend account", () => {
  test("a new key asks for the parked status to be lifted, and names no status itself", () => {
    const rekey = { credential: "new-key" }
    expect(unparksVend(vendRow(), rekey)).toBe(true)
    expect(operatorPatch(vendRow(), rekey, cipher()).status).toBeUndefined()
    // Never past a status the operator names, never without a key, never an inference account.
    expect(unparksVend(vendRow(), { ...rekey, status: "disabled" })).toBe(false)
    expect(unparksVend(vendRow(), {})).toBe(false)
    expect(unparksVend(llmRow, rekey)).toBe(false)
  })
})
