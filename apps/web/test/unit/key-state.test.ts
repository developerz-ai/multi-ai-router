import { describe, expect, test } from "bun:test"
import type { ApiKeyView } from "../../src/lib/api/types"
import {
  EXPIRY_WARNING_DAYS,
  expiresSoon,
  groupKeysByState,
  keyState,
} from "../../src/lib/key-state"

const NOW = Date.parse("2026-11-23T00:00:00Z")
const DAY_MS = 86_400_000

test("a key past its expiry is expired, not active; revoked wins over both", () => {
  const at = (expiresAt: string | null, revoked = false) => keyState({ expiresAt, revoked }, NOW)
  expect(at(null)).toBe("active")
  expect(at("2026-11-24T00:00:00Z")).toBe("active")
  expect(at("2026-11-23T00:00:00Z")).toBe("expired")
  expect(at("2026-11-22T00:00:00Z")).toBe("expired")
  expect(at("2026-11-22T00:00:00Z", true)).toBe("revoked")
})

describe("expiresSoon", () => {
  const at = (offsetMs: number | null, revoked = false) =>
    expiresSoon(
      {
        expiresAt: offsetMs === null ? null : new Date(NOW + offsetMs).toISOString(),
        revoked,
      },
      NOW,
    )

  test("the window is 30 days", () => {
    expect(EXPIRY_WARNING_DAYS).toBe(30)
  })

  test("exactly 30 days out is amber; one millisecond further is not", () => {
    expect(at(30 * DAY_MS)).toBe(true)
    expect(at(30 * DAY_MS + 1)).toBe(false)
  })

  test("a key expiring tomorrow is amber; one that never expires is not", () => {
    expect(at(DAY_MS)).toBe(true)
    expect(at(null)).toBe(false)
  })

  test("an already-expired or revoked key is not 'soon': its state says more", () => {
    expect(at(0)).toBe(false)
    expect(at(-DAY_MS)).toBe(false)
    expect(at(DAY_MS, true)).toBe(false)
  })
})

describe("groupKeysByState", () => {
  const key = (id: string, over: Partial<ApiKeyView> = {}) =>
    ({ id, revoked: false, expiresAt: null, ...over }) as ApiKeyView

  test("splits into active / expired / revoked, keeping list order within each", () => {
    const groups = groupKeysByState(
      [
        key("a"),
        key("r", { revoked: true }),
        key("e", { expiresAt: "2026-11-01T00:00:00Z" }),
        key("b"),
      ],
      NOW,
    )
    expect(groups.active.map((k) => k.id)).toEqual(["a", "b"])
    expect(groups.expired.map((k) => k.id)).toEqual(["e"])
    expect(groups.revoked.map((k) => k.id)).toEqual(["r"])
  })
})
