import { describe, expect, test } from "bun:test"
import { createRouter, memoryHistory } from "@solidjs/router"
import { render } from "@solidjs/web"
import type { AccountView } from "../../src/lib/api/types"
import { timelineGroups } from "../../src/lib/capacity-timeline"
import type { AxisMode } from "../../src/lib/time-axis"
import { CapacityTimeline } from "../../src/routes/overview/CapacityTimeline"
import { DAY, HOUR, NOW, window, withWindows } from "../support/overview-fleet"

function mount(
  accounts: readonly AccountView[],
  run: (root: HTMLElement) => void,
  mode: AxisMode = "zoom",
): void {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const groups = timelineGroups(accounts, NOW)
  const Router = createRouter({
    routes: [{ path: "/", component: () => <CapacityTimeline groups={groups} mode={mode} nowMs={NOW} /> }],
    history: memoryHistory(),
  })
  const dispose = render(
    () => (
      <Router>{(props) => props.children}</Router>
    ),
    root,
  )
  try {
    run(root)
  } finally {
    dispose()
    root.remove()
  }
}

const lane = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("li")].find((item) => item.textContent?.includes(label))

describe("CapacityTimeline", () => {
  test("an exhausted lane draws no reset tick and no countdown, and offers Top up", () => {
    const broke = withWindows({ label: "broke", status: "exhausted" }, [
      window("five_hour", 1, NOW + HOUR, { spent: true }),
      window("seven_day", 1, NOW + DAY),
    ])
    mount([broke], (root) => {
      const item = lane(root, "broke")
      expect(item?.querySelector("[class*='tick']")).toBeNull()
      expect(item?.querySelector("[class*='countdown']")).toBeNull()
      expect(item?.querySelector("[class*='bar']")).toBeNull()
      expect(item?.textContent).toContain("Needs top-up · no reset is coming")
      expect(item?.querySelector("a")?.textContent).toBe("Top up broke: re-check after paying")
    })
  })

  test("a reauth lane renders no windows, a dashed outline and Reconnect", () => {
    const lapsed = withWindows({ label: "lapsed", status: "needs_reauth" }, [
      window("five_hour", 0.3, NOW + HOUR),
    ])
    mount([lapsed], (root) => {
      const item = lane(root, "lapsed")
      expect(item?.querySelector("[class*='bar']")).toBeNull()
      expect(item?.querySelector("[class*='outReauth']")).not.toBeNull()
      expect(item?.textContent).toContain("windows unknown until reconnected")
      expect(item?.querySelector("a")?.textContent).toContain("Reconnect")
    })
  })

  test("a spent window is hatched and an estimated reset is marked est.", () => {
    const busy = withWindows({ label: "busy" }, [
      window("five_hour", 1, NOW + HOUR, { spent: true }),
      window("seven_day", 0.7, NOW + 2 * DAY, { resetSource: "estimated" }),
    ])
    mount([busy], (root) => {
      const item = lane(root, "busy")
      expect(item?.querySelector("[class*='spent']")).not.toBeNull()
      expect(item?.querySelector("[class*='estimated']")).not.toBeNull()
      expect(item?.querySelector("[class*='tickLabel']")?.textContent).toContain("est.")
    })
  })

  test("the 5h bar carries its use beside it: a share, or spent", () => {
    const busy = withWindows({ label: "busy" }, [
      window("five_hour", 1, NOW + HOUR, { spent: true }),
    ])
    const easy = withWindows({ label: "easy" }, [window("five_hour", 0.71, NOW + 2 * HOUR)])
    mount([busy, easy], (root) => {
      expect(lane(root, "busy")?.querySelector("[data-bar-label]")?.textContent).toBe("5h spent")
      expect(lane(root, "easy")?.querySelector("[data-bar-label]")?.textContent).toBe("5h 71%")
    })
  })

  test("a cooling lane shows a countdown and the absolute time under it", () => {
    const cooling = withWindows({ label: "cool", status: "cooling_down" }, [], NOW + 2 * HOUR)
    mount([cooling], (root) => {
      const item = lane(root, "cool")
      expect(item?.querySelector("[class*='countdown']")?.textContent).toBe("back in 2h")
      expect(item?.querySelector("[class*='nextAt']")?.textContent).toMatch(/\d/)
    })
  })

  test("every lane carries a text alternative naming its next event; the track is hidden", () => {
    mount(
      [
        withWindows({ label: "alpha" }, [window("five_hour", 0.4, NOW + 3 * HOUR)]),
        withWindows({ label: "broke", status: "exhausted" }, []),
      ],
      (root) => {
        const sentences = [...root.querySelectorAll("li > [class*='srOnly']")].map(
          (node) => node.textContent,
        )
        expect(sentences).toHaveLength(2)
        expect(sentences[0]).toContain("alpha: Active; 5h window 40% used")
        expect(sentences[0]).toContain("next: reset")
        expect(sentences[1]).toBe("broke: Needs top-up · no reset is coming")
        for (const track of root.querySelectorAll("[class*='track']")) {
          expect(track.getAttribute("aria-hidden")).toBe("true")
        }
      },
    )
  })

  test("groups read 'N of M routable', and the even axis drops the focus strip", () => {
    mount(
      [
        withWindows({}, [window("five_hour", 0.1, NOW + HOUR)]),
        withWindows({ status: "cooling_down" }, [], NOW + HOUR),
      ],
      (root) => {
        expect(root.textContent).toContain("Claude subscriptions · 1 of 2 routable")
        expect(root.querySelector("[class*='focus']")).toBeNull()
      },
      "even",
    )
  })

  test("a reset outside the visible axis draws no tick and no edge-pinned label", () => {
    const later = withWindows({ label: "later" }, [window("seven_day", 0.3, NOW + 3 * DAY)])
    mount(
      [later],
      (root) => {
        expect(lane(root, "later")?.querySelector("[class*='tick']")).toBeNull()
      },
      "day",
    )
    mount([later], (root) => {
      expect(lane(root, "later")?.querySelector("[class*='tickLabel']")?.textContent).toContain(
        "7d ·",
      )
    })
  })

  test("a reset label near the track's start flips to the tick's other side", () => {
    const soon = withWindows({ label: "soon" }, [window("seven_day", 0.3, NOW + HOUR)])
    mount(
      [soon],
      (root) => {
        const label = lane(root, "soon")?.querySelector("[class*='tickLabel']")
        expect(label?.className).toContain("tickLabelAfter")
      },
      "day",
    )
  })

  test("a reset label is boxed inside the track on the side with more room, never clipped", () => {
    // 5h into the phone's 24h axis is 62.5px of a 300px track: too close to the start for a label
    // ending before the tick. The label goes after it, in a box that ends at the track's end and
    // may only grow back from there (min-width: max-content), so neither edge clips it.
    const early = withWindows({ label: "early" }, [window("seven_day", 0.3, NOW + 5 * HOUR)])
    const late = withWindows({ label: "late" }, [window("seven_day", 0.3, NOW + 18 * HOUR)])
    mount(
      [early, late],
      (root) => {
        const after = lane(root, "early")?.querySelector<HTMLElement>("[class*='tickLabel']")
        expect(after?.className).toContain("tickLabelAfter")
        expect(after?.style.width).toBe("calc(79.167% - 4px)")
        const before = lane(root, "late")?.querySelector<HTMLElement>("[class*='tickLabel']")
        expect(before?.className).not.toContain("tickLabelAfter")
        expect(before?.style.width).toBe("calc(75.000% - 4px)")
      },
      "day",
    )
  })

  test("the 5h bar label flips side at the track's midpoint; the 7d reset label keeps the bottom row", () => {
    // Day axis: now is the track's start, noon-from-now its midpoint. Class names are asserted
    // (DOM, not layout): the side is the class, and the rows are the two label kinds.
    const early = withWindows({ label: "early" }, [
      window("five_hour", 0.4, NOW + 2 * HOUR),
      window("seven_day", 0.3, NOW + 20 * HOUR),
    ])
    const late = withWindows({ label: "late" }, [window("five_hour", 0.4, NOW + 15 * HOUR)])
    mount(
      [early, late],
      (root) => {
        const earlyBar = lane(root, "early")?.querySelector("[data-bar-label]")
        expect(earlyBar?.className).toContain("barLabelAfter")
        const lateBar = lane(root, "late")?.querySelector("[data-bar-label]")
        expect(lateBar).not.toBeNull()
        expect(lateBar?.className).not.toContain("barLabelAfter")
        const reset = [...(lane(root, "early")?.querySelectorAll("span") ?? [])].find((span) =>
          span.textContent?.startsWith("7d ·"),
        )
        expect(reset?.className).toContain("tickLabel")
        expect(reset?.className).not.toContain("barLabel")
        expect(reset?.hasAttribute("data-bar-label")).toBe(false)
      },
      "day",
    )
  })

  test("a clock tick label right beside now is suppressed", () => {
    const local = new Date(NOW)
    const nearNoon = new Date(
      local.getFullYear(),
      local.getMonth(),
      local.getDate(),
      11,
      55,
    ).getTime()
    const root = document.createElement("div")
    const Router = createRouter({
      routes: [{ path: "/", component: () => <CapacityTimeline groups={[]} mode="day" nowMs={nearNoon} /> }],
      history: memoryHistory(),
    })
    const dispose = render(
      () => (
        <Router>{(props) => props.children}</Router>
      ),
      root,
    )
    try {
      const labels = [...root.querySelectorAll("[class*='axisTick']")].map(
        (node) => node.textContent,
      )
      expect(labels).toHaveLength(3)
    } finally {
      dispose()
    }
  })
})