import { expect, spyOn, test } from "bun:test"
import { createJitteredRefreshTimer } from "../../../src/services/snapshots/timer"

interface FakeTimer {
  readonly callback: () => void
  cancelled: boolean
  fired: boolean
  unref(): void
}

// Plan 101, 04.5: the timer the three warm stores shared by copy.
test("a failing tick reports once, keeps running, and stop ends it", async () => {
  const scheduled: FakeTimer[] = []
  const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
  ) => {
    const handle: FakeTimer = {
      callback,
      cancelled: false,
      fired: false,
      unref() {},
    }
    scheduled.push(handle)
    return handle as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof setTimeout)
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
    handle: number | Timer | undefined,
  ) => {
    if (handle !== undefined) (handle as unknown as FakeTimer).cancelled = true
  }) as unknown as typeof clearTimeout)

  // A cancelled or already-fired handle is one a real timer would never invoke again. The timer
  // re-arms inside its callback, so advancing one handle here creates the next.
  const driveNextTick = async (): Promise<boolean> => {
    const handle = scheduled.find((h) => !h.cancelled && !h.fired)
    if (handle === undefined) return false
    handle.fired = true
    handle.callback()
    // refresh() is async and its rejection is reported from a .catch handler on the microtask
    // queue; drain it before the caller inspects the errors.
    await Promise.resolve()
    await Promise.resolve()
    return true
  }

  try {
    let ticks = 0
    const errors: unknown[] = []
    const timer = createJitteredRefreshTimer({
      intervalMs: 5,
      jitter: (ms) => ms,
      refresh: async () => {
        ticks++
        if (ticks === 1) throw new Error("database unavailable")
      },
      onError: (error) => errors.push(error),
    })

    timer.start()
    timer.start()
    // Two starts leave one chain waiting, not two.
    expect(scheduled.filter((h) => !h.cancelled && !h.fired)).toHaveLength(1)

    expect(await driveNextTick()).toBe(true)
    expect(errors).toHaveLength(1)
    expect(ticks).toBe(1)
    // One tick re-armed exactly one successor, not a second chain from the double start.
    expect(scheduled.filter((h) => !h.cancelled && !h.fired)).toHaveLength(1)

    expect(await driveNextTick()).toBe(true)
    expect(errors).toHaveLength(1)
    expect(ticks).toBe(2)
    expect(scheduled.filter((h) => !h.cancelled && !h.fired)).toHaveLength(1)
    const stoppedAt = ticks

    timer.stop()
    // stop cleared the pending handle: there is no tick left to advance.
    expect(await driveNextTick()).toBe(false)
    expect(ticks).toBe(stoppedAt)
  } finally {
    setTimeoutSpy.mockRestore()
    clearTimeoutSpy.mockRestore()
  }
})
