import { describe, expect, test } from "bun:test"
import { attentionCount } from "../../src/lib/nav-counts"
import { attentionHref, attentionRows, urgentCount } from "../../src/lib/overview-attention"
import { DAY, fleetAccount, NOW } from "../support/overview-fleet"

const credential = (renewsAtMs: number) => ({
  expiresAt: new Date(renewsAtMs).toISOString(),
  subscriptionType: "max",
  rateLimitTier: null,
  present: true,
})

describe("attentionRows", () => {
  test("a needs_reauth account is one row with Reconnect", () => {
    const rows = attentionRows([fleetAccount({ id: "a", status: "needs_reauth" })], NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe("reauth")
    expect(rows[0]?.urgent).toBe(true)
    expect(rows[0]?.text).toBe("login expired")
    expect(rows[0]?.action).toEqual({ label: "Reconnect", href: "/accounts?reconnect=a" })
  })

  test("an exhausted account is one row with Top up, says needs top-up, and carries no time", () => {
    const rows = attentionRows([fleetAccount({ id: "x", status: "exhausted" })], NOW)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.urgent).toBe(true)
    expect(rows[0]?.action).toEqual({
      label: "Top up",
      href: "/accounts?recheck=x",
      detail: "re-check after paying",
    })
    expect(rows[0]?.text).toContain("needs top-up")
    expect(rows[0]?.text).not.toMatch(/\d/)
  })

  test("reauth rows come before exhausted ones, the quiet rows after both", () => {
    const rows = attentionRows(
      [
        fleetAccount({ label: "soon", credential: credential(NOW + 3 * DAY) }),
        fleetAccount({ label: "broke", status: "exhausted" }),
        fleetAccount({
          label: "refused",
          provider: "zai",
          status: "cooling_down",
          availability: {
            configuredStatus: "active",
            resetsAt: null,
            resetSource: "unknown",
            cooldownReason: "credential-rejected",
            lastCheckedAt: null,
            consecutiveFailures: 1,
            inFlight: 0,
          },
        }),
        fleetAccount({ label: "gone", status: "needs_reauth" }),
      ],
      NOW,
    )
    expect(rows.map((row) => [row.account.label, row.kind, row.urgent])).toEqual([
      ["gone", "reauth", true],
      ["broke", "exhausted", true],
      ["refused", "rejected", false],
      ["soon", "expiring", false],
    ])
  })

  test("nothing renders when nothing needs a person", () => {
    const rows = attentionRows(
      [
        fleetAccount(),
        fleetAccount({ status: "cooling_down" }),
        fleetAccount({ status: "disabled", credential: credential(NOW - DAY) }),
        fleetAccount({ credential: credential(NOW + 20 * DAY) }),
      ],
      NOW,
    )
    expect(rows).toEqual([])
  })

  test("the red count equals the sidebar's urgent count for the same list", () => {
    const fleet = [
      fleetAccount({ status: "needs_reauth" }),
      fleetAccount({ status: "exhausted" }),
      fleetAccount({ status: "exhausted" }),
      fleetAccount({ credential: credential(NOW + DAY) }),
      fleetAccount({ status: "cooling_down" }),
      fleetAccount({ status: "disabled" }),
    ]
    expect(urgentCount(attentionRows(fleet, NOW))).toBe(3)
    expect(urgentCount(attentionRows(fleet, NOW))).toBe(attentionCount(fleet) ?? -1)
  })

  test("the deep link escapes the account id", () => {
    expect(attentionHref("reauth", "a b&c")).toBe("/accounts?reconnect=a%20b%26c")
  })
})
