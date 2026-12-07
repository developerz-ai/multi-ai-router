import { describe, expect, test } from "bun:test"
import { type LeaseCandidate, selectLeaseAccount } from "../../../src/services/leases/select"

const AT = new Date("2026-12-06T12:00:00.000Z")
const later = (seconds: number) => new Date(AT.getTime() + seconds * 1_000)
const ready = (id: string, activeLeases = 0): LeaseCandidate => ({
  id,
  state: "ready",
  activeLeases,
})

describe("selectLeaseAccount", () => {
  test("a non-ready account is never selected, even holding the fewest leases", () => {
    const pick = selectLeaseAccount(
      [
        { id: "drained", state: "exhausted", activeLeases: 0 },
        { id: "cooling", state: "cooling_down", resetAt: later(30), activeLeases: 0 },
        { id: "dead", state: "needs_reauth", activeLeases: 0 },
        ready("busy", 7),
      ],
      0,
    )
    expect(pick).toEqual({ kind: "selected", accountId: "busy" })
  })

  test("fewest active leases wins", () => {
    expect(selectLeaseAccount([ready("a", 3), ready("b", 1), ready("c", 2)], 0)).toEqual({
      kind: "selected",
      accountId: "b",
    })
  })

  test("a tie rotates round-robin over the declared order", () => {
    const tied = [ready("a", 1), ready("b", 1), ready("c", 4), ready("d", 1)]
    const picks = [0, 1, 2, 3].map((rotation) => selectLeaseAccount(tied, rotation))
    expect(picks.map((pick) => (pick.kind === "selected" ? pick.accountId : pick.kind))).toEqual([
      "a",
      "b",
      "d",
      "a",
    ])
  })

  test("none ready but some cooling answers the earliest reset", () => {
    expect(
      selectLeaseAccount(
        [
          { id: "a", state: "cooling_down", resetAt: later(90), activeLeases: 0 },
          { id: "b", state: "exhausted", activeLeases: 0 },
          { id: "c", state: "cooling_down", resetAt: later(30), activeLeases: 0 },
        ],
        0,
      ),
    ).toEqual({ kind: "cooling", retryAt: later(30) })
  })

  test("all exhausted is a human's problem, not a clock's", () => {
    expect(
      selectLeaseAccount(
        [
          { id: "a", state: "exhausted", activeLeases: 0 },
          { id: "b", state: "disabled", activeLeases: 0 },
        ],
        0,
      ),
    ).toEqual({ kind: "exhausted" })
  })

  test("only dead or disabled keys is unavailable, and no vend account is empty", () => {
    expect(selectLeaseAccount([{ id: "a", state: "needs_reauth", activeLeases: 0 }], 0)).toEqual({
      kind: "unavailable",
    })
    expect(selectLeaseAccount([], 3)).toEqual({ kind: "empty" })
  })
})
