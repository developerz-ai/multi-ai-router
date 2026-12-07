import { describe, expect, test } from "bun:test"
import type { VendAccountStatus } from "../../src/lib/api/vend"
import {
  describeVendReset,
  formatLeaseCount,
  formatVendBalance,
  isVendPool,
  leaseReportedLabel,
  vendReadySummary,
  vendStateLabel,
  vendStateStatus,
} from "../../src/lib/vend-status"

const NOW = Date.parse("2026-12-06T12:00:00.000Z")

const row = (over: Partial<VendAccountStatus>): VendAccountStatus => ({
  accountId: "kubeez-1",
  label: "kubeez-1",
  state: "ready",
  activeLeases: 0,
  ...over,
})

describe("describeVendReset", () => {
  test("a cooling key counts down to an absolute instant", () => {
    const reset = describeVendReset(
      row({ state: "cooling_down", resetAt: "2026-12-06T12:01:30.000Z" }),
      NOW,
    )
    expect(reset).toEqual({ kind: "countdown", text: "in 1m 30s", atMs: NOW + 90_000 })
  })

  test("an exhausted key needs a top-up and never counts down, even with a stray reset", () => {
    const reset = describeVendReset(
      row({ state: "exhausted", resetAt: "2026-12-06T12:01:30.000Z" }),
      NOW,
    )
    expect(reset.kind).toBe("needs_topup")
    expect(reset.text).toBe("Needs top-up — no reset")
    expect(reset.atMs).toBeNull()
  })

  test("a passed reset is due, and a missing one is unknown rather than a fact", () => {
    expect(
      describeVendReset(row({ state: "cooling_down", resetAt: "2026-12-06T11:00:00.000Z" }), NOW)
        .kind,
    ).toBe("due")
    expect(describeVendReset(row({ state: "cooling_down" }), NOW)).toEqual({
      kind: "unknown",
      text: "Reset unknown",
      atMs: null,
    })
  })

  test("a ready, disabled or rejected key has no reset to show", () => {
    expect(describeVendReset(row({ state: "ready" }), NOW).atMs).toBeNull()
    expect(describeVendReset(row({ state: "disabled" }), NOW).text).toBe("—")
    expect(describeVendReset(row({ state: "needs_reauth" }), NOW).text).toBe(
      "Rotate the key in Accounts",
    )
  })
})

describe("vend state presentation", () => {
  test("ready is drawn as active; every other state is the account status of the same name", () => {
    expect(vendStateStatus("ready")).toBe("active")
    expect(vendStateStatus("cooling_down")).toBe("cooling_down")
    expect(vendStateStatus("exhausted")).toBe("exhausted")
    expect(vendStateLabel("ready")).toBe("Ready")
    expect(vendStateLabel("needs_reauth")).toBe("Key rejected")
  })

  test("summary counts ready keys only", () => {
    expect(
      vendReadySummary([
        row({ state: "ready" }),
        row({ state: "exhausted" }),
        row({ state: "cooling_down" }),
      ]),
    ).toBe("1 of 3 ready")
  })

  test("lease counts and reported states read as words", () => {
    expect(formatLeaseCount(1)).toBe("1 active lease")
    expect(formatLeaseCount(3)).toBe("3 active leases")
    expect(leaseReportedLabel(null)).toBe("—")
    expect(leaseReportedLabel("rate_limited")).toBe("rate limited")
    expect(leaseReportedLabel("invalid")).toBe("invalid key")
    expect(leaseReportedLabel("from_the_future")).toBe("from_the_future")
  })

  test("no balance probe is a dash, never a zero", () => {
    expect(formatVendBalance(undefined)).toBe("—")
    expect(formatVendBalance(null)).toBe("—")
    expect(formatVendBalance(0)).toBe("0")
  })
})

describe("isVendPool", () => {
  test("any generic-key member makes it a vend pool", () => {
    expect(isVendPool({ members: [] })).toBe(false)
    expect(
      isVendPool({
        members: [
          {
            accountId: "a",
            label: "a",
            provider: "generic-key",
            status: "active",
            weight: 100,
            priority: 0,
          },
        ],
      }),
    ).toBe(true)
  })
})
