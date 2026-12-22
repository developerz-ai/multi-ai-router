import { describe, expect, test } from "bun:test"
import type { AccountRow } from "@multi-ai-router/db"
import type { AccountsService } from "../../../src/services/accounts"
import { withVendEdits } from "../../../src/services/leases"
import { createVendCooling, type VendKey } from "../../../src/services/leases/cooling"
import { createVendTransitions } from "../../../src/services/leases/transitions"

/** A rate-limit cooldown is one key's, and its end is announced once, by whoever gets there first. */
const NOW = new Date("2026-12-22T12:00:00.000Z")
const OLD: VendKey = { id: "acc-1", authMaterial: "sealed-old" }
const NEW: VendKey = { id: "acc-1", authMaterial: "sealed-new" }
const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000)
const soon = () => new Date(Date.now() + 20)

describe("a vend key's cooldown", () => {
  test("is not the next key's, and an account has one at a time", () => {
    const cooling = createVendCooling({ now: () => NOW, onExpired: () => undefined })
    cooling.set(OLD, inSeconds(900))
    expect(cooling.until(OLD, NOW)).toEqual(inSeconds(900))
    expect(cooling.until(NEW, NOW)).toBeUndefined()
    cooling.set(NEW, inSeconds(60))
    expect(cooling.until(NEW, NOW)).toEqual(inSeconds(60))
    expect(cooling.until(NEW, inSeconds(60))).toBeUndefined()
    expect(cooling.clear(NEW.id)).toBe(true)
    expect(cooling.clear(NEW.id)).toBe(false)
  })

  test("takes its timer with it when it is replaced or cleared", async () => {
    let expired = 0
    const cooling = createVendCooling({ now: () => new Date(), onExpired: () => expired++ })
    cooling.set(OLD, soon())
    cooling.set(NEW, soon())
    await Bun.sleep(60)
    expect(expired).toBe(1)
    cooling.set(NEW, soon())
    cooling.clear(NEW.id)
    cooling.set(NEW, soon())
    cooling.stop()
    await Bun.sleep(60)
    expect(expired).toBe(1)
  })
})

/** The state machine over one stored row. `hold` keeps the next read waiting until it is let go. */
function machine(provider = "generic-key") {
  const row = { ...NEW, provider, label: "kubeez-1", status: "active" } as AccountRow
  const heard: string[] = []
  let gate: Promise<void> = Promise.resolve()
  const now = () => new Date()
  const cooling = createVendCooling({
    now,
    onExpired: (accountId) => void transitions.cooldownExpired(accountId),
  })
  const transitions = createVendTransitions({
    accounts: {
      findById: async () => {
        await gate
        return row
      },
      updateStatusWhen: async () => undefined,
    },
    vendAccounts: { park: async () => undefined },
    cooling,
    notifier: {
      announce: async (_account, { state }, cause) => void heard.push(`${state} ${cause}`),
    },
    now,
  })
  const hold = () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    gate = promise
    return resolve
  }
  return { row, heard, cooling, transitions, hold }
}

describe("the end of a cooldown", () => {
  test("is announced once when its timer and Re-check now meet", async () => {
    for (const first of ["timer", "operator"] as const) {
      const { row, heard, cooling, transitions, hold } = machine()
      const release = hold()
      cooling.set(row, soon())
      const early = first === "operator" ? transitions.operatorRecheck(row.id) : undefined
      await Bun.sleep(60)
      const recheck = early ?? transitions.operatorRecheck(row.id)
      release()
      await recheck
      await Bun.sleep(5)
      expect(heard).toEqual([first === "timer" ? "ready cooldown_expired" : "ready operator"])
    }
  })

  test("is not announced over a report that cooled the account again", async () => {
    const { row, heard, cooling, transitions, hold } = machine()
    cooling.set(row, soon())
    const release = hold()
    const until = new Date(Date.now() + 120)
    const reported = transitions.applyReport(row, { kind: "cooling_down", until })
    await Bun.sleep(60)
    release()
    expect(await reported).toEqual({ state: "cooling_down", resetAt: until })
    await Bun.sleep(5)
    expect(heard).toEqual(["cooling_down report"])
    await Bun.sleep(100)
    expect(heard).toEqual(["cooling_down report", "ready cooldown_expired"])
  })
})

describe("an operator's edit of an account", () => {
  test("that vends no key is only passed through", async () => {
    const { row, heard, transitions } = machine("anthropic-api")
    const edited = await transitions.operatorEdit(row.id, async () => {
      row.authMaterial = "sealed-next"
      return "edited"
    })
    expect(edited).toBe("edited")
    expect(heard).toEqual([])
  })

  test("that deletes it takes its cooldown along; a refused delete does not", async () => {
    const { row, cooling, transitions } = machine()
    const later = new Date(Date.now() + 900_000)
    let deleted = false
    const inner = {
      remove: async () => (deleted ? { ok: true } : { ok: false }),
    } as unknown as AccountsService
    const accounts = withVendEdits(inner, transitions)
    cooling.set(row, later)
    await accounts.remove(row.id)
    expect(cooling.clear(row.id)).toBe(true)
    cooling.set(row, later)
    deleted = true
    await accounts.remove(row.id)
    expect(cooling.clear(row.id)).toBe(false)
  })
})
