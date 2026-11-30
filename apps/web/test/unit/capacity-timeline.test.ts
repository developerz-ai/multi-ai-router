import { describe, expect, test } from "bun:test"
import {
  EXHAUSTED_STATE,
  laneSummary,
  REAUTH_STATE,
  timelineGroups,
  timelineLane,
} from "../../src/lib/capacity-timeline"
import { DAY, fleetAccount, HOUR, NOW, window, withWindows } from "../support/overview-fleet"

const at = (ms: number) => `@${(ms - NOW) / HOUR}h`

describe("timelineLane", () => {
  test("a subscription lane draws its 5h and 7d windows from open to reset", () => {
    const lane = timelineLane(
      withWindows({}, [
        window("five_hour", 0.62, NOW + 2 * HOUR),
        window("seven_day", 0.4, NOW + 3 * DAY, { resetSource: "estimated" }),
      ]),
      NOW,
    )
    expect(lane.kind).toBe("windows")
    expect(lane.fiveHour).toMatchObject({
      startMs: NOW - 3 * HOUR,
      endMs: NOW + 2 * HOUR,
      used: 0.62,
    })
    expect(lane.week).toMatchObject({ endMs: NOW + 3 * DAY, estimated: true })
    expect(lane.fresh).toEqual({ startMs: NOW + 2 * HOUR, endMs: NOW + 7 * HOUR })
    expect(lane.next?.atMs).toBe(NOW + 2 * HOUR)
  })

  test("an exhausted lane has no bars, no reset tick and no next event, whatever its windows say", () => {
    const lane = timelineLane(
      withWindows({ status: "exhausted" }, [
        window("five_hour", 1, NOW + HOUR, { spent: true }),
        window("seven_day", 1, NOW + DAY),
      ]),
      NOW,
    )
    expect(lane).toMatchObject({ kind: "exhausted", state: EXHAUSTED_STATE })
    expect([lane.fiveHour, lane.week, lane.fresh, lane.next]).toEqual([null, null, null, null])
    expect(lane.state).not.toMatch(/\d/)
  })

  test("a reauth lane renders no windows", () => {
    const lane = timelineLane(
      withWindows({ status: "needs_reauth" }, [window("five_hour", 0.2, NOW + HOUR)]),
      NOW,
    )
    expect(lane).toMatchObject({ kind: "reauth", state: REAUTH_STATE, fiveHour: null, week: null })
  })

  test("a metered account is a thin 'no windows' lane", () => {
    const lane = timelineLane(fleetAccount({ provider: "openai-api", billing: "metered" }), NOW)
    expect(lane).toMatchObject({ kind: "metered", state: "Metered · no windows" })
  })

  test("a cooling lane's fresh segment starts when it comes back", () => {
    const lane = timelineLane(
      withWindows({ status: "cooling_down" }, [window("five_hour", 1, NOW + 3 * HOUR)], NOW + HOUR),
      NOW,
    )
    expect(lane.fresh?.startMs).toBe(NOW + HOUR)
    expect(lane.next).toMatchObject({ atMs: NOW + HOUR, back: true })
    expect(lane.routable).toBe(false)
  })

  test("a spent window stays flagged for the hatch", () => {
    const lane = timelineLane(
      withWindows({}, [window("five_hour", 1, NOW + HOUR, { spent: true })]),
      NOW,
    )
    expect(lane.fiveHour?.spent).toBe(true)
    expect(lane.state).toBe("5h spent")
  })
})

describe("timelineGroups", () => {
  test("one lane per account, grouped by provider, routable counted per group", () => {
    const groups = timelineGroups(
      [
        withWindows({}, [window("five_hour", 0.1, NOW + HOUR)]),
        withWindows({}, [window("five_hour", 1, NOW + HOUR, { spent: true })]),
        fleetAccount({ status: "exhausted" }),
        fleetAccount({ provider: "openai-api", billing: "metered" }),
      ],
      NOW,
    )
    expect(groups.map((group) => [group.name, group.lanes.length, group.routable])).toEqual([
      ["Claude subscriptions", 3, 1],
      ["OpenAI API", 1, 1],
    ])
  })
})

describe("laneSummary", () => {
  test("names each window, marks estimates, and ends on the next event", () => {
    const lane = timelineLane(
      withWindows({ label: "alpha" }, [
        window("five_hour", 0.62, NOW + 2 * HOUR, { resetSource: "estimated" }),
      ]),
      NOW,
    )
    expect(laneSummary(lane, NOW, at)).toBe(
      "alpha: Active; 5h window 62% used, resets @2h (est.); next: reset @2h (est.)",
    )
  })

  test("an exhausted lane's sentence carries no time", () => {
    const lane = timelineLane(withWindows({ label: "broke", status: "exhausted" }, []), NOW)
    expect(laneSummary(lane, NOW, at)).toBe(`broke: ${EXHAUSTED_STATE}`)
  })
})

describe("review #585: held lanes and the binding week", () => {
  test("a cooling lane's fresh segment starts at the latest hold", () => {
    const lane = timelineLane(
      withWindows(
        { status: "cooling_down" },
        [window("five_hour", 1, NOW + 3 * HOUR, { spent: true })],
        NOW + HOUR,
      ),
      NOW,
    )
    expect(lane.fresh?.startMs).toBe(NOW + 3 * HOUR)
    expect(lane.next).toMatchObject({ atMs: NOW + 3 * HOUR, back: true })
  })

  test("a held lane with a hold of unknown length has no fresh segment and no forecast", () => {
    const lane = timelineLane(withWindows({ status: "cooling_down" }, [], null), NOW)
    expect(lane.fresh).toBeNull()
    expect(lane.next).toBeNull()
  })

  test("a spent per-model week wins over an unspent general one, and is named", () => {
    const lane = timelineLane(
      withWindows({ label: "opus" }, [
        window("seven_day", 0.41, NOW + 3 * DAY),
        window("seven_day_opus", 1, NOW + 2 * DAY, { spent: true }),
      ]),
      NOW,
    )
    expect(lane.week).toMatchObject({ window: "seven_day_opus", label: "7d Opus", spent: true })
    expect(laneSummary(lane, NOW, at)).toContain("7d Opus window 100% used, spent")
  })
})

describe("review #585 round 2: lanes", () => {
  test("a cooling metered account keeps its cooling state on the thin lane", () => {
    const lane = timelineLane(
      withWindows(
        { provider: "openai-api", billing: "metered", status: "cooling_down" },
        [],
        NOW + HOUR,
      ),
      NOW,
    )
    expect(lane.kind).toBe("metered")
    expect(lane.state).toBe("Cooling down · no windows")
    expect(laneSummary(lane, NOW, at)).toContain("Cooling down")
  })
})

describe("review #585 round 3", () => {
  const lostLogin = {
    expiresAt: null,
    subscriptionType: "max",
    rateLimitTier: null,
    present: false,
  }

  test("a lost-login lane gets no fresh segment and no next event", () => {
    const lane = timelineLane(
      withWindows({ credential: lostLogin }, [
        window("five_hour", 0.2, NOW + HOUR),
        window("seven_day", 0.9, NOW + DAY),
      ]),
      NOW,
    )
    expect(lane.fresh).toBeNull()
    expect(lane.next).toBeNull()
    expect(lane.state).toBe("Login gone · reconnect")
  })

  test("an expired unspent week does not beat a live per-model week", () => {
    const lane = timelineLane(
      withWindows({}, [
        window("seven_day", 0.2, NOW - HOUR),
        window("seven_day_opus", 0.9, NOW + 2 * DAY),
      ]),
      NOW,
    )
    expect(lane.week?.window).toBe("seven_day_opus")
  })

  test("a spent week with an unknown reset keeps its name and says reset unknown", () => {
    const lane = timelineLane(
      withWindows({ label: "blocked" }, [window("seven_day_opus", 1, null, { spent: true })]),
      NOW,
    )
    expect(lane.week).toBeNull()
    expect(lane.state).toBe("7d Opus spent · reset unknown")
    expect(laneSummary(lane, NOW, at)).toContain("7d Opus spent · reset unknown")
  })

  test("an active metered account with windows forecasts its reset like any other", () => {
    const lane = timelineLane(
      withWindows({ provider: "openai-api", billing: "metered", label: "api" }, [
        window("five_hour", 0.4, NOW + HOUR),
      ]),
      NOW,
    )
    expect(lane.next).toMatchObject({ atMs: NOW + HOUR, back: false })
    expect(lane.fresh?.startMs).toBe(NOW + HOUR)
  })
})

describe("review #585/#586 minors", () => {
  test("a spent week with an unknown reset binds over a spent week that resets tomorrow", () => {
    const lane = timelineLane(
      withWindows({ label: "held" }, [
        window("seven_day_opus", 1, NOW + DAY, { spent: true }),
        window("seven_day_sonnet", 1, null, { spent: true }),
      ]),
      NOW,
    )
    expect(lane.week).toBeNull()
    expect(lane.state).toBe("7d Sonnet spent · reset unknown")
  })
})
