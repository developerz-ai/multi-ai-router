import { describe, expect, test } from "bun:test"
import {
  createEgressCheckNudge,
  type NudgeClock,
} from "../../../src/services/accounts/egress/nudge"

/** A hand-driven clock: timers fire only when the test advances time. */
function manualClock() {
  let at = 0
  let timers: { due: number; fn: () => void; live: boolean }[] = []
  const clock: NudgeClock = {
    after(delayMs, fn) {
      const timer = { due: at + delayMs, fn, live: true }
      timers.push(timer)
      return () => {
        timer.live = false
      }
    },
    now: () => at,
  }
  const advance = async (ms: number) => {
    at += ms
    const due = timers.filter((timer) => timer.live && timer.due <= at)
    timers = timers.filter((timer) => !due.includes(timer))
    for (const timer of due) timer.fn()
    // Let the early run and its settlement resolve.
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }
  const armed = () => timers.filter((timer) => timer.live).length
  return { clock, advance, armed }
}

function harness(options: { ran?: boolean } = {}) {
  const time = manualClock()
  const warns: string[] = []
  const nudge = createEgressCheckNudge({
    delayMs: 1_000,
    minGapMs: 60_000,
    logger: { warn: (msg) => void warns.push(msg) },
    clock: time.clock,
  })
  const sweeps: (readonly string[])[] = []
  nudge.attach(async () => {
    sweeps.push(nudge.take())
    return options.ran ?? true
  })
  return { ...time, nudge, sweeps, warns }
}

describe("the egress check nudge", () => {
  test("no nudge, no early run", async () => {
    const h = harness()
    await h.advance(10_000)
    expect(h.armed()).toBe(0)
    expect(h.sweeps).toEqual([])
  })

  test("a burst of nudges makes one early run, after the delay, with every account in it", async () => {
    const h = harness()
    for (let i = 0; i < 50; i++) h.nudge.nudge(i % 2 === 0 ? "a" : "b")
    expect(h.armed()).toBe(1)
    await h.advance(999)
    expect(h.sweeps).toEqual([])
    await h.advance(1)
    expect(h.sweeps).toEqual([["a", "b"]])
    expect(h.armed()).toBe(0)
  })

  test("an account handed to a sweep is not accepted again within the gap", async () => {
    const h = harness()
    h.nudge.nudge("a")
    await h.advance(1_000)
    h.nudge.nudge("a")
    expect(h.armed()).toBe(0)
    await h.advance(59_999)
    h.nudge.nudge("a")
    expect(h.armed()).toBe(0)
    await h.advance(1)
    h.nudge.nudge("a")
    await h.advance(1_000)
    expect(h.sweeps).toEqual([["a"], ["a"]])
  })

  test("the gap is per account: another account still gets its early run", async () => {
    const h = harness()
    h.nudge.nudge("a")
    await h.advance(1_000)
    h.nudge.nudge("a")
    h.nudge.nudge("b")
    await h.advance(1_000)
    expect(h.sweeps).toEqual([["a"], ["b"]])
  })

  test("nudges during a run earn one more run after it, not one each", async () => {
    const time = manualClock()
    const sweeps: (readonly string[])[] = []
    let finish: (() => void) | undefined
    const nudge = createEgressCheckNudge({
      delayMs: 1_000,
      minGapMs: 60_000,
      logger: { warn: () => {} },
      clock: time.clock,
    })
    nudge.attach(async () => {
      sweeps.push(nudge.take())
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      return true
    })
    nudge.nudge("a")
    await time.advance(1_000)
    nudge.nudge("b")
    nudge.nudge("c")
    expect(time.armed()).toBe(0)
    finish?.()
    await time.advance(0)
    expect(time.armed()).toBe(1)
    await time.advance(1_000)
    expect(sweeps).toEqual([["a"], ["b", "c"]])
  })

  test("a run that did not happen (lock held elsewhere, shutdown) leaves its accounts to the timer", async () => {
    const time = manualClock()
    const nudge = createEgressCheckNudge({
      delayMs: 1_000,
      minGapMs: 60_000,
      logger: { warn: () => {} },
      clock: time.clock,
    })
    let runs = 0
    nudge.attach(async () => {
      runs += 1
      return false
    })
    nudge.nudge("a")
    await time.advance(1_000)
    await time.advance(10_000)
    expect(runs).toBe(1)
    expect(time.armed()).toBe(0)
    // The task's own tick still finds it.
    expect(nudge.take()).toEqual(["a"])
  })

  test("a run that throws is logged and never re-armed in a loop", async () => {
    const time = manualClock()
    const warns: string[] = []
    const nudge = createEgressCheckNudge({
      delayMs: 1_000,
      minGapMs: 60_000,
      logger: { warn: (msg) => void warns.push(msg) },
      clock: time.clock,
    })
    nudge.attach(async () => {
      throw new Error("lock pool down")
    })
    nudge.nudge("a")
    await time.advance(1_000)
    expect(warns).toEqual(["early egress proxy check failed"])
    expect(time.armed()).toBe(0)
  })

  test("nudges before the scheduler is attached wait for it", async () => {
    const time = manualClock()
    const nudge = createEgressCheckNudge({
      delayMs: 1_000,
      minGapMs: 60_000,
      logger: { warn: () => {} },
      clock: time.clock,
    })
    nudge.nudge("a")
    expect(time.armed()).toBe(0)
    const sweeps: (readonly string[])[] = []
    nudge.attach(async () => {
      sweeps.push(nudge.take())
      return true
    })
    await time.advance(1_000)
    expect(sweeps).toEqual([["a"]])
  })

  test("after stop nothing is armed, and a pending run is cancelled", async () => {
    const h = harness()
    h.nudge.nudge("a")
    h.nudge.stop()
    h.nudge.nudge("b")
    await h.advance(10_000)
    expect(h.sweeps).toEqual([])
    expect(h.armed()).toBe(0)
  })
})
