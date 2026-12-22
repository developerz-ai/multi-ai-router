import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import { createVendCooling, type VendKey } from "../../../src/services/leases/cooling"
import { cooldownExpired, type VendTransitionDeps } from "../../../src/services/leases/transitions"

/** A rate-limit cooldown belongs to one key. The account may hold another by the time it ends. */
const NOW = new Date("2026-12-22T12:00:00.000Z")
const OLD: VendKey = { id: "acc-1", authMaterial: "sealed-old" }
const NEW: VendKey = { id: "acc-1", authMaterial: "sealed-new" }
const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000)

describe("a vend key's cooldown", () => {
  test("neither sets, moves nor clears the one of the key that replaced it", () => {
    const cooling = createVendCooling({ now: () => NOW, onExpired: () => undefined })
    cooling.set(OLD, inSeconds(900))
    expect(cooling.until(NEW, NOW)).toBeUndefined()
    cooling.set(NEW, inSeconds(60))
    cooling.set(OLD, inSeconds(1_800))
    expect(cooling.until(NEW, NOW)).toEqual(inSeconds(60))
    cooling.clear(OLD)
    expect(cooling.until(NEW, NOW)).toEqual(inSeconds(60))
    cooling.stop()
    expect(cooling.until(NEW, NOW)).toBeUndefined()
  })

  test("announces its end only while the account still holds the key", async () => {
    const announced: string[] = []
    const row = { ...NEW, label: "kubeez-1", status: "active" } as AccountRow
    const deps: VendTransitionDeps = {
      accounts: { findById: async () => row, updateStatusWhen: async () => undefined },
      vendAccounts: { park: async () => undefined },
      cooling: createVendCooling({ now: () => NOW, onExpired: () => undefined }),
      notifier: { announce: async ({ state }) => void announced.push(state) },
      now: () => NOW,
    }
    await cooldownExpired(deps, OLD)
    expect(announced).toEqual([])
    await cooldownExpired(deps, NEW)
    expect(announced).toEqual(["ready"])
  })
})
