import { describe, expect, test } from "bun:test"
import {
  leaseExpiry,
  reportVerdict,
  secondsUntil,
  vendStateOf,
} from "../../../src/services/leases/state"

const AT = new Date("2026-12-06T12:00:00.000Z")
const later = (seconds: number) => new Date(AT.getTime() + seconds * 1_000)

describe("vendStateOf", () => {
  test("durable blocks outrank a cooldown, and a lapsed cooldown reads ready", () => {
    const base = { hasCredential: true, coolingUntil: later(60) }
    expect(vendStateOf({ ...base, status: "disabled" }, AT)).toBe("disabled")
    expect(vendStateOf({ ...base, status: "needs_reauth" }, AT)).toBe("needs_reauth")
    expect(vendStateOf({ ...base, status: "exhausted" }, AT)).toBe("exhausted")
    expect(vendStateOf({ ...base, status: "active" }, AT)).toBe("cooling_down")
    expect(vendStateOf({ ...base, status: "active" }, later(60))).toBe("ready")
    expect(vendStateOf({ status: "active", hasCredential: true }, AT)).toBe("ready")
  })

  test("an account holding no key is never ready", () => {
    expect(vendStateOf({ status: "active", hasCredential: false }, AT)).toBe("needs_reauth")
  })
})

describe("reportVerdict", () => {
  test("exhausted parks, invalid needs a new key, rate limited cools on a clock", () => {
    expect(reportVerdict("exhausted", 30, 60, AT)).toEqual({ kind: "exhausted" })
    expect(reportVerdict("invalid", undefined, 60, AT)).toEqual({ kind: "needs_reauth" })
    expect(reportVerdict("rate_limited", 30, 60, AT)).toEqual({
      kind: "cooling_down",
      until: later(30),
    })
    expect(reportVerdict("rate_limited", undefined, 60, AT)).toEqual({
      kind: "cooling_down",
      until: later(60),
    })
  })
})

describe("leaseExpiry", () => {
  const config = { leaseDefaultTtlSeconds: 900, leaseMaxTtlSeconds: 3_600 }

  test("the default, the asked TTL, and never past the ceiling", () => {
    expect(leaseExpiry(AT, undefined, config)).toEqual(later(900))
    expect(leaseExpiry(AT, 120, config)).toEqual(later(120))
    expect(leaseExpiry(AT, 99_999, config)).toEqual(later(3_600))
  })

  test("Retry-After is whole seconds and never zero", () => {
    expect(secondsUntil(later(1.2), AT)).toBe(2)
    expect(secondsUntil(AT, AT)).toBe(1)
  })
})
