import { describe, expect, test } from "bun:test"
import { nextEvents, tightestPoint } from "../../src/lib/overview-events"
import { capacityLeft, fleetRunway, heldUntil } from "../../src/lib/overview-runway"
import {
  DAY,
  fleetAccount,
  HOUR,
  MINUTE,
  NOW,
  window,
  withWindows,
} from "../support/overview-fleet"

describe("capacityLeft", () => {
  test("a routable account has one minus its binding (most used) window", () => {
    const account = withWindows({}, [
      window("five_hour", 0.3, NOW + HOUR),
      window("seven_day", 0.6, NOW + 2 * DAY),
    ])
    expect(capacityLeft(account, NOW)).toBeCloseTo(0.4)
  })

  test("cooling, exhausted and reauth count as 0% left whatever the windows say", () => {
    const windows = [window("five_hour", 0.1, NOW + HOUR)]
    for (const status of ["cooling_down", "exhausted", "needs_reauth"] as const) {
      expect(capacityLeft(withWindows({ status }, windows), NOW)).toBe(0)
    }
  })

  test("an active account blocked by a spent window is 0% left", () => {
    const account = withWindows({}, [window("five_hour", 0.5, NOW + HOUR, { spent: true })])
    expect(capacityLeft(account, NOW)).toBe(0)
  })

  test("no reading is unknown, not 100%", () => {
    expect(capacityLeft(withWindows({}, [window("five_hour", null, null)]), NOW)).toBeNull()
  })
})

describe("fleetRunway", () => {
  test("averages per family, excludes metered, and names the next reset", () => {
    const runway = fleetRunway(
      [
        withWindows({ label: "a" }, [window("five_hour", 0.2, NOW + 3 * HOUR)]),
        withWindows({ label: "b" }, [window("five_hour", 0.6, NOW + 104 * MINUTE)]),
        withWindows({ label: "c", status: "cooling_down" }, [], NOW + 2 * HOUR),
        withWindows({ label: "x", status: "exhausted" }, [
          window("five_hour", 0, NOW + 10 * MINUTE),
        ]),
        withWindows({ provider: "openai-oauth" }, [window("five_hour", 0.54, NOW + 51 * MINUTE)]),
        fleetAccount({ provider: "openai-api", billing: "metered" }),
        fleetAccount({ status: "disabled" }),
      ],
      NOW,
    )
    expect(runway.metered).toBe(1)
    expect(runway.families.map((family) => family.name)).toEqual(["Claude", "ChatGPT"])
    const [claude, chatgpt] = runway.families
    // (0.8 + 0.4 + 0 + 0) / 4 — the exhausted account's stale window is not a reset.
    expect(claude?.left).toBeCloseTo(0.3)
    expect(claude?.accounts).toBe(4)
    expect(claude?.nextReset).toEqual({ atMs: NOW + 104 * MINUTE, estimated: false })
    expect(chatgpt?.left).toBeCloseTo(0.46)
  })

  test("an estimated reset stays marked as one", () => {
    const runway = fleetRunway(
      [withWindows({}, [window("five_hour", 0.1, NOW + HOUR, { resetSource: "estimated" })])],
      NOW,
    )
    expect(runway.families[0]?.nextReset).toEqual({ atMs: NOW + HOUR, estimated: true })
  })

  test("a family with no readings says unknown and counts the unread", () => {
    const runway = fleetRunway([withWindows({}, [])], NOW)
    expect(runway.families[0]?.left).toBeNull()
    expect(runway.families[0]?.unread).toBe(1)
  })
})

describe("nextEvents", () => {
  test("one event per account inside 12 hours, soonest first, cooling reads as back", () => {
    const events = nextEvents(
      [
        withWindows({ label: "alpha" }, [
          window("five_hour", 0.5, NOW + 3 * HOUR),
          window("seven_day", 0.5, NOW + 2 * DAY),
        ]),
        withWindows({ label: "bravo" }, [window("five_hour", 0.5, NOW + 104 * MINUTE)]),
        withWindows({ label: "charlie", status: "cooling_down" }, [], NOW + 2 * HOUR),
        withWindows({ label: "later" }, [window("five_hour", 0.5, NOW + 13 * HOUR)]),
        withWindows({ label: "broke", status: "exhausted" }, [window("five_hour", 1, NOW + HOUR)]),
        withWindows({ label: "gone", status: "needs_reauth" }, [
          window("five_hour", 1, NOW + HOUR),
        ]),
      ],
      NOW,
    )
    expect(events.map((event) => [event.label, event.atMs - NOW, event.back])).toEqual([
      ["bravo", 104 * MINUTE, false],
      ["charlie", 2 * HOUR, true],
      ["alpha", 3 * HOUR, false],
    ])
  })

  test("a past or unknown reset is not an event", () => {
    const events = nextEvents(
      [withWindows({}, [window("five_hour", 0.5, NOW - MINUTE), window("seven_day", 0.5, null)])],
      NOW,
    )
    expect(events).toEqual([])
  })
})

describe("tightestPoint", () => {
  test("the week window closest to its limit, and when it frees", () => {
    const point = tightestPoint(
      [
        withWindows({ label: "alpha" }, [window("seven_day", 0.4, NOW + DAY)]),
        withWindows({ label: "charlie" }, [
          window("five_hour", 0.99, NOW + HOUR),
          window("seven_day", 0.82, NOW + 2 * DAY, { resetSource: "estimated" }),
        ]),
        withWindows({ label: "broke", status: "exhausted" }, [window("seven_day", 1, NOW + DAY)]),
      ],
      NOW,
    )
    expect(point).toMatchObject({
      label: "charlie",
      windowLabel: "7d",
      used: 0.82,
      resetsAtMs: NOW + 2 * DAY,
      estimated: true,
    })
  })

  test("null when no week window has a reading and a reset", () => {
    expect(tightestPoint([withWindows({}, [window("seven_day", null, NOW + DAY)])], NOW)).toBeNull()
  })
})

describe("review #585: expired readings and held accounts", () => {
  test("a window whose reset has passed no longer binds the capacity left", () => {
    const account = withWindows({}, [
      window("five_hour", 0.9, NOW - MINUTE),
      window("seven_day", 0.3, NOW + 2 * DAY),
    ])
    expect(capacityLeft(account, NOW)).toBeCloseTo(0.7)
  })

  test("a cooling account comes back at the latest hold, not at an earlier window reset", () => {
    const cooling = withWindows(
      { label: "charlie", status: "cooling_down" },
      [window("five_hour", 0.5, NOW + HOUR)],
      NOW + 2 * HOUR,
    )
    expect(heldUntil(cooling, NOW)).toEqual({ atMs: NOW + 2 * HOUR, estimated: false })
    expect(fleetRunway([cooling], NOW).families[0]?.nextReset?.atMs).toBe(NOW + 2 * HOUR)
    expect(nextEvents([cooling], NOW).map((event) => event.atMs)).toEqual([NOW + 2 * HOUR])
  })

  test("a cooldown ending before a spent window's reset is back at that reset", () => {
    const held = withWindows(
      { label: "held", status: "cooling_down" },
      [window("five_hour", 1, NOW + 3 * HOUR, { spent: true, resetSource: "estimated" })],
      NOW + HOUR,
    )
    expect(heldUntil(held, NOW)).toEqual({ atMs: NOW + 3 * HOUR, estimated: true })
    expect(nextEvents([held], NOW)).toMatchObject([{ atMs: NOW + 3 * HOUR, back: true }])
  })

  test("an active account blocked by a spent window is back at that window's reset", () => {
    const spent = withWindows({}, [
      window("five_hour", 0.2, NOW + HOUR),
      window("seven_day", 1, NOW + 2 * DAY, { spent: true }),
    ])
    expect(nextEvents([spent], NOW, 3 * DAY)).toMatchObject([{ atMs: NOW + 2 * DAY, back: true }])
  })

  test("any hold of unknown length gives no return forecast", () => {
    const unknown = withWindows(
      { status: "cooling_down" },
      [window("seven_day", 1, null, { spent: true })],
      NOW + HOUR,
    )
    expect(heldUntil(unknown, NOW)).toBeNull()
    expect(nextEvents([unknown], NOW)).toEqual([])
    expect(fleetRunway([unknown], NOW).families[0]?.nextReset).toBeNull()
  })
})

describe("review #585 round 2", () => {
  const lostLogin = {
    expiresAt: null,
    subscriptionType: "max",
    rateLimitTier: null,
    present: false,
  }

  test("an active sub whose login is gone adds no headroom and no forecast", () => {
    const gone = withWindows({ credential: lostLogin }, [window("five_hour", 0.2, NOW + HOUR)])
    expect(capacityLeft(gone, NOW)).toBe(0)
    expect(fleetRunway([gone], NOW).families[0]?.nextReset).toBeNull()
    expect(nextEvents([gone], NOW)).toEqual([])
  })

  test("a spent window whose estimated reset passed keeps blocking until a fresh snapshot", () => {
    const stale = withWindows({}, [
      window("five_hour", 1, NOW - MINUTE, { spent: true, resetSource: "estimated" }),
      window("seven_day", 0.3, NOW + 2 * DAY),
    ])
    expect(capacityLeft(stale, NOW)).toBe(0)
  })

  test("a tie for the latest hold stays estimated if any tied hold is", () => {
    const tied = withWindows(
      { status: "cooling_down" },
      [window("five_hour", 1, NOW + HOUR, { spent: true, resetSource: "estimated" })],
      NOW + HOUR,
    )
    expect(heldUntil(tied, NOW)).toEqual({ atMs: NOW + HOUR, estimated: true })
  })
})

describe("review #585 round 3: every forecast skips a person-only account", () => {
  const lostLogin = {
    expiresAt: null,
    subscriptionType: "max",
    rateLimitTier: null,
    present: false,
  }

  test("a lost-login account's week is never the tightest point", () => {
    const fleet = [
      withWindows({ label: "gone", credential: lostLogin }, [window("seven_day", 0.9, NOW + DAY)]),
      withWindows({ label: "ok" }, [window("seven_day", 0.5, NOW + 2 * DAY)]),
    ]
    expect(tightestPoint(fleet, NOW)?.label).toBe("ok")
  })

  test("an expired week reading is never the tightest point", () => {
    const fleet = [
      withWindows({ label: "stale" }, [
        window("seven_day", 0.95, NOW - MINUTE),
        window("seven_day_opus", 0.4, NOW + DAY),
      ]),
    ]
    expect(tightestPoint(fleet, NOW)?.window).toBe("seven_day_opus")
  })

  test("an active metered account with a window reset is in the next 12 hours", () => {
    const metered = withWindows({ provider: "openai-api", billing: "metered", label: "api" }, [
      window("five_hour", 0.4, NOW + HOUR),
    ])
    expect(nextEvents([metered], NOW).map((event) => event.label)).toEqual(["api"])
  })
})
