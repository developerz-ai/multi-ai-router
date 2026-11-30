import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { nextEvents, tightestPoint } from "../../src/lib/overview-events"
import { fleetRunway } from "../../src/lib/overview-runway"
import { RunwayHeadline } from "../../src/routes/overview/RunwayHeadline"
import { SummaryCards } from "../../src/routes/overview/SummaryCards"
import {
  DAY,
  fleetAccount,
  HOUR,
  MINUTE,
  NOW,
  window,
  withWindows,
} from "../support/overview-fleet"

function text(node: () => import("solid-js").JSX.Element): string {
  const root = document.createElement("div")
  const dispose = render(node, root)
  const out = root.textContent ?? ""
  dispose()
  return out
}

const fleet = [
  withWindows({ label: "alpha" }, [window("five_hour", 0.55, NOW + 104 * MINUTE)]),
  withWindows({ label: "bravo" }, [window("five_hour", 0.55, NOW + 3 * HOUR)]),
  withWindows({ label: "chatgpt", provider: "openai-oauth" }, [
    window("five_hour", 0.54, NOW + 51 * MINUTE, { resetSource: "estimated" }),
  ]),
  fleetAccount({ provider: "openai-api", billing: "metered" }),
]

describe("RunwayHeadline", () => {
  test("leads with the largest family, one line for the others, and names metered", () => {
    const out = text(() => <RunwayHeadline nowMs={NOW} runway={fleetRunway(fleet, NOW)} />)
    expect(out).toContain("45% of Claude capacity left · next reset in 1h 44m")
    expect(out).toContain("ChatGPT 46% left, next reset in 51m est.")
    expect(out).toContain("1 metered account left out of the runway")
  })

  test("a metered account with a 5h window is still left out, and never said to have no windows", () => {
    const withWindow = withWindows({ provider: "openai-api", billing: "metered", label: "api" }, [
      window("five_hour", 0.9, NOW + HOUR),
    ])
    const runway = fleetRunway([...fleet, withWindow], NOW)
    const out = text(() => <RunwayHeadline nowMs={NOW} runway={runway} />)
    expect(out).toContain("2 metered accounts left out of the runway")
    expect(out).not.toContain("no windows")
    expect(out).toContain("45% of Claude capacity left · next reset in 1h 44m")
  })
})

describe("SummaryCards", () => {
  test("metered and notional sit side by side and are never summed", () => {
    const usage = {
      isPending: false,
      isError: false,
      data: { totals: { costMetered: 9.6, costNotional: 118.34 } },
    } as never
    const accounts = [
      ...fleet,
      withWindows({ label: "charlie" }, [window("seven_day", 0.82, NOW + 2 * DAY)]),
    ]
    const out = text(() => (
      <SummaryCards
        events={nextEvents(accounts, NOW)}
        nowMs={NOW}
        tightest={tightestPoint(accounts, NOW)}
        usage={usage}
      />
    ))
    expect(out).toContain("$9.60 metered")
    expect(out).toContain("$118.34 notional")
    expect(out).not.toContain("$127.94")
    expect(out).toContain("3 resets")
    expect(out).toContain("charlie's 7d window is 82% used until then")
  })
})
