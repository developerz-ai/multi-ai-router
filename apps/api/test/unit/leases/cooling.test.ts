import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import { createVendCooling, type VendKey } from "../../../src/services/leases/cooling"
import { cooldownExpired, type VendTransitionDeps } from "../../../src/services/leases/transitions"

/** A rate-limit cooldown belongs to one key. The account may hold another by the time it ends. */
const NOW = new Date("2026-12-22T12:00:00.000Z")
const OLD: VendKey = { id: "acc-1", authRecoveryVersion: 3 }
const NEW: VendKey = { id: "acc-1", authRecoveryVersion: 4 }
const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000)

describe("a vend key's cooldown", () => {
  test("is refused, moved and cleared by no key it replaced", () => {
    const cooling = createVendCooling({ now: () => NOW, onExpired: () => undefined })
    expect(cooling.set(OLD, inSeconds(900))).toBe(true)
    expect(cooling.until(NEW, NOW)).toBeUndefined()
    // Nobody announced the new key yet: its own report is how this process learns of it.
    expect(cooling.set(NEW, inSeconds(60))).toBe(true)
    expect(cooling.set(OLD, inSeconds(1_800))).toBe(false)
    expect(cooling.holds(OLD)).toBe(false)
    cooling.clear(OLD)
    expect(cooling.until(NEW, NOW)).toEqual(inSeconds(60))
    expect(cooling.until(OLD, NOW)).toBeUndefined()
    cooling.stop()
    expect(cooling.until(NEW, NOW)).toBeUndefined()
  })

  test("takes its timer with it when the key is replaced, and a late report starts none", async () => {
    const expired: number[] = []
    const cooling = createVendCooling({
      now: () => new Date(),
      onExpired: (key) => expired.push(key.authRecoveryVersion),
    })
    const soon = () => new Date(Date.now() + 20)
    cooling.set(OLD, soon())
    expect(cooling.holds(NEW)).toBe(true)
    cooling.set(OLD, soon())
    await Bun.sleep(60)
    expect(expired).toEqual([])
    cooling.set(NEW, soon())
    await Bun.sleep(60)
    expect(expired).toEqual([NEW.authRecoveryVersion])
  })

  test("announces its end only while the account still holds the key", async () => {
    const announced: string[] = []
    const row = {
      ...NEW,
      authMaterial: "sealed",
      label: "kubeez-1",
      status: "active",
    } as AccountRow
    const deps: VendTransitionDeps = {
      accounts: { findById: async () => row, updateStatusWhen: async () => undefined },
      vendAccounts: { park: async () => undefined },
      cooling: createVendCooling({ now: () => NOW, onExpired: () => undefined }),
      notifier: { audience: async () => (transition) => void announced.push(transition.state) },
      now: () => NOW,
    }
    await cooldownExpired(deps, OLD)
    expect(announced).toEqual([])
    await cooldownExpired(deps, NEW)
    expect(announced).toEqual(["ready"])
  })
})
