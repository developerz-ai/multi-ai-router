import { describe, expect, test } from "bun:test"
import type { PoolMemberRow, PoolRow } from "@multi-ai-router/db"
import { createInventoryMetrics } from "../../../src/observability/inventory"
import { createRegistry } from "../../../src/observability/registry"
import { loadCatalog } from "../../../src/services/catalog"
import { selectAccounts } from "../../../src/services/routing"
import { accountRow } from "../../support/account-row"

/**
 * Key vending (plan 101): a `generic-key` account sits in the same pools as LLM accounts, and
 * inference must never pick it. The warm catalog leaves it out, so every reader of the catalog —
 * selection first — is blind to it by construction, not by a per-request check.
 */

const AT = new Date("2026-12-06T00:00:00.000Z")
const POOL = "99999999-9999-4999-8999-999999999999"
const VEND = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const LLM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

const pool: PoolRow = {
  id: POOL,
  name: "mixed",
  policy: "round-robin",
  kind: "vend",
  overflowAccountId: VEND,
  freeTail: false,
  emptySince: null,
  createdAt: AT,
  updatedAt: AT,
}

const member = (accountId: string, priority: number): PoolMemberRow => ({
  id: crypto.randomUUID(),
  poolId: POOL,
  accountId,
  weight: 100,
  priority,
  createdAt: AT,
})

async function mixedCatalog() {
  return loadCatalog({
    read: async () => ({
      accounts: [
        // First in the pool's order, active, no model list: as an inference account it would be
        // passthrough for any model and win every round-robin turn it was offered.
        accountRow({
          id: VEND,
          label: "kubeez-1",
          provider: "generic-key",
          billing: "metered",
          authMaterial: "sealed",
          baseUrl: "https://api.kubeez.com",
          vendProfile: { service: "kubeez", authHeader: "X-API-Key", authScheme: "raw" },
        }),
        accountRow({ id: LLM, label: "zai", provider: "zai", billing: "metered" }),
      ],
      pools: [pool],
      members: [member(VEND, 0), member(LLM, 1)],
      windows: [],
      recoveries: [],
    }),
  })
}

describe("vend accounts never reach inference routing", () => {
  test("an inference request on a mixed pool never selects the vend account", async () => {
    const catalog = await mixedCatalog()
    for (let rotation = 0; rotation < 4; rotation += 1) {
      const result = selectAccounts(
        {
          accounts: catalog.accounts.map((account) => account.snapshot),
          pools: catalog.pools.map((entry) => ({ ...entry, rotationCounter: rotation })),
          now: AT,
        },
        {
          sessionKey: `s-${rotation}`,
          model: "glm-4.7",
          keyScope: { kind: "pools", poolIds: [POOL] },
        },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      expect(result.candidates.map((candidate) => candidate.account.id)).toEqual([LLM])
    }
  })

  test("the warm catalog holds neither the vend account, its membership nor its overflow role", async () => {
    const catalog = await mixedCatalog()
    expect(catalog.accounts.map((account) => account.id)).toEqual([LLM])
    expect(catalog.pools[0]?.members.map((entry) => entry.accountId)).toEqual([LLM])
    expect(catalog.pools[0]?.kind).toBe("inference")
    expect(catalog.pools[0]?.overflowAccountId).toBeUndefined()
  })

  test("a mixed pool with an exhausted inference member exposes an inference outage", async () => {
    const catalog = await mixedCatalog()
    const registry = createRegistry()
    createInventoryMetrics(registry, {}).collect({
      accounts: catalog.accounts.map((account) => ({ ...account.snapshot, status: "exhausted" })),
      pools: catalog.pools,
      now: AT,
    })
    expect(registry.expose()).toContain(
      `router_pool_serving_members{pool_id="${POOL}",kind="inference",pool_name="mixed"} 0`,
    )
  })

  test("a vend-only pool is labelled vend and counts no inference serving members", async () => {
    const catalog = await loadCatalog({
      read: async () => ({
        accounts: [
          accountRow({
            id: VEND,
            label: "kubeez-1",
            provider: "generic-key",
            billing: "metered",
            authMaterial: "sealed",
            baseUrl: "https://api.kubeez.com",
            vendProfile: { service: "kubeez", authHeader: "X-API-Key", authScheme: "raw" },
          }),
          accountRow({ id: LLM, label: "zai", provider: "zai", billing: "metered" }),
        ],
        pools: [pool],
        members: [member(VEND, 0)],
        windows: [],
        recoveries: [],
      }),
    })
    const registry = createRegistry()
    const metrics = createInventoryMetrics(registry, {})
    metrics.collect({
      accounts: catalog.accounts.map((account) => account.snapshot),
      pools: catalog.pools,
      now: AT,
    })

    // The gauge consumes the vend-filtered warm catalog: the vend account and its membership
    // are absent, so the vend-labelled pool has no inference serving members.
    expect(registry.expose()).toContain(
      `router_pool_serving_members{pool_id="${POOL}",kind="vend",pool_name="mixed"} 0`,
    )
    expect(registry.expose()).not.toContain(
      `router_pool_serving_members{pool_id="${POOL}",kind="inference"`,
    )
  })
})
