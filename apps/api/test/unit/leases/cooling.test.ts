import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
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

// The clock and the timers move only when a test says so: a paused CI runner changes nothing.
beforeEach(() => void jest.useFakeTimers({ now: NOW }))
afterEach(() => void jest.useRealTimers())
/** Lets the clock run, and then everything that came of it. */
async function pass(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms)
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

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
    await pass(60)
    expect(expired).toBe(1)
    cooling.set(NEW, soon())
    cooling.clear(NEW.id)
    cooling.set(NEW, soon())
    cooling.stop()
    await pass(60)
    expect(expired).toBe(1)
  })
})

/** The state machine over one stored row. `hold` and `holdEvents` keep reads or events waiting. */
function machine(provider = "generic-key") {
  const row = { ...NEW, provider, label: "kubeez-1", status: "active" } as AccountRow
  const heard: string[] = []
  let gate: Promise<void> = Promise.resolve()
  let events: Promise<void> = Promise.resolve()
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
      announce: async (_account, { state }, cause) => {
        await events
        heard.push(`${state} ${cause}`)
      },
    },
    now,
  })
  const hold = () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    gate = promise
    return resolve
  }
  const holdEvents = () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    events = promise
    return resolve
  }
  return { row, heard, cooling, transitions, hold, holdEvents }
}

describe("the end of a cooldown", () => {
  test("is announced once when its timer and Re-check now meet", async () => {
    for (const first of ["timer", "operator"] as const) {
      const { row, heard, cooling, transitions, hold } = machine()
      const release = hold()
      cooling.set(row, soon())
      const early = first === "operator" ? transitions.operatorRecheck(row.id) : undefined
      await pass(60)
      const recheck = early ?? transitions.operatorRecheck(row.id)
      release()
      await recheck
      await pass(0)
      expect(heard).toEqual([first === "timer" ? "ready cooldown_expired" : "ready operator"])
    }
  })

  test("is not announced over a report that cooled the account again", async () => {
    const { row, heard, cooling, transitions, hold } = machine()
    cooling.set(row, soon())
    const release = hold()
    const until = new Date(Date.now() + 120)
    const reported = transitions.endLease(row.id, (applyReport) =>
      applyReport(row, { kind: "cooling_down", until }),
    )
    await pass(60)
    release()
    expect(await reported).toEqual({ state: "cooling_down", resetAt: until })
    await pass(0)
    expect(heard).toEqual(["cooling_down report"])
    await pass(60)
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

  test("that disables it waits until a Re-check now has said ready", async () => {
    const { row, heard, cooling, transitions, holdEvents } = machine()
    const inner = {
      disable: async () => {
        heard.push("disabled")
        return { ok: true }
      },
    } as unknown as AccountsService
    cooling.set(row, inSeconds(900))
    const release = holdEvents()
    const recheck = transitions.operatorRecheck(row.id)
    await pass(0)
    const disabled = withVendEdits(inner, transitions).disable(row.id)
    await pass(0)
    expect(heard).toEqual([])
    release()
    await Promise.all([recheck, disabled])
    expect(heard).toEqual(["ready operator", "disabled"])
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
