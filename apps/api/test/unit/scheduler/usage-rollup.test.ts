import { describe, expect, test } from "bun:test"
import { createUsageRollupTask } from "../../../src/scheduler"
import { silentLogger } from "./fixtures"

const NOW = new Date("2026-07-25T14:30:00Z")

describe("the usage history registration task", () => {
  test("an already aborted signal cannot begin a registration batch", async () => {
    let calls = 0
    const task = createUsageRollupTask({
      history: {
        backfill: async () => {
          calls += 1
          return { processed: 1, remaining: false }
        },
      },
      intervalMs: 60_000,
      batchSize: 2,
    })
    const controller = new AbortController()
    controller.abort()
    expect(await task.run({ now: NOW, logger: silentLogger(), signal: controller.signal })).toEqual(
      { outcome: "partial", itemsProcessed: 0 },
    )
    expect(calls).toBe(0)
  })

  test("drains bounded atomic registration batches and stops at a confirmed empty backlog", async () => {
    const limits: number[] = []
    const task = createUsageRollupTask({
      history: {
        backfill: async ({ limit }) => {
          limits.push(limit)
          return { processed: limits.length === 3 ? 0 : 2, remaining: limits.length < 3 }
        },
      },
      intervalMs: 60_000,
      batchSize: 2,
    })
    expect(
      await task.run({ now: NOW, logger: silentLogger(), signal: new AbortController().signal }),
    ).toEqual({ outcome: "success", itemsProcessed: 4 })
    expect(limits).toEqual([2, 2, 2])
  })

  test("shutdown waits for the current batch but never begins another", async () => {
    const controller = new AbortController()
    let calls = 0
    const task = createUsageRollupTask({
      history: {
        backfill: async () => {
          calls += 1
          controller.abort()
          return { processed: 2, remaining: true }
        },
      },
      intervalMs: 60_000,
      batchSize: 2,
    })
    expect(await task.run({ now: NOW, logger: silentLogger(), signal: controller.signal })).toEqual(
      { outcome: "partial", itemsProcessed: 2 },
    )
    expect(calls).toBe(1)
  })

  test("a competing worker holding pending rows yields rather than spinning", async () => {
    let calls = 0
    const task = createUsageRollupTask({
      history: {
        backfill: async () => {
          calls += 1
          return { processed: 0, remaining: true }
        },
      },
      intervalMs: 60_000,
      batchSize: 2,
    })
    expect(
      await task.run({ now: NOW, logger: silentLogger(), signal: new AbortController().signal }),
    ).toEqual({ outcome: "partial", itemsProcessed: 0 })
    expect(calls).toBe(1)
  })

  // 08.2 / 10.5 / 12.9: the floored backfill never sees rows a lock-free writer landed below the
  // watermark, so a full pass runs on its own long cadence.
  describe("the full scan", () => {
    const HOUR_MS = 3_600_000
    type Backfill = (input: {
      readonly limit: number
      readonly fullScan?: boolean
    }) => Promise<{ processed: number; remaining: boolean }>

    /** Ticks at the given hours; each answers with its outcome and the mode of every batch it ran. */
    const ticks = async (hours: readonly number[], backfill: Backfill) => {
      let modes: string[] = []
      const task = createUsageRollupTask({
        history: {
          backfill: (input) => {
            modes.push(input.fullScan === true ? "full" : "recent")
            return backfill(input)
          },
        },
        intervalMs: HOUR_MS,
        batchSize: 2,
        fullScanEveryMs: 24 * HOUR_MS,
      })
      const seen: { outcome: string; modes: string[]; error?: string }[] = []
      for (const hour of hours) {
        modes = []
        const { outcome, error } = await task.run({
          now: new Date(NOW.getTime() + hour * HOUR_MS),
          logger: silentLogger(),
          signal: new AbortController().signal,
        })
        seen.push({ outcome, modes, ...(error === undefined ? {} : { error }) })
      }
      return seen
    }

    test("follows the incremental pass on the first tick, then once per configured period", async () => {
      const seen = await ticks([0, 1, 23, 24, 25], async () => ({ processed: 0, remaining: false }))
      expect(seen.map((tick) => tick.modes)).toEqual([
        ["recent", "full"],
        ["recent"],
        ["recent"],
        ["recent", "full"],
        ["recent"],
      ])
    })

    test("resumes on the next tick, after the incremental pass, when it was interrupted", async () => {
      let interrupted = true
      const seen = await ticks([0, 1, 2], async ({ fullScan }) => {
        const remaining = fullScan === true && interrupted
        if (remaining) interrupted = false
        return { processed: 0, remaining }
      })
      expect(seen).toEqual([
        { outcome: "partial", modes: ["recent", "full"] },
        { outcome: "success", modes: ["recent", "full"] },
        { outcome: "success", modes: ["recent"] },
      ])
    })

    // A scan of the whole table can outrun the statement timeout every time it is tried. Run first
    // and retried every tick, it kept the incremental pass from ever registering anything.
    test("one that always times out costs its own period, never the incremental passes", async () => {
      let batches = 0
      const seen = await ticks([0, 1, 23, 24, 25], async ({ fullScan }) => {
        if (fullScan !== true) return { processed: 0, remaining: false }
        // The first attempt gets one batch in, so what fails from then on is a resumed scan.
        if (batches++ === 0) return { processed: 2, remaining: true }
        throw new Error("canceling statement due to statement timeout")
      })
      const error = "canceling statement due to statement timeout"
      expect(seen).toEqual([
        { outcome: "failed", modes: ["recent", "full", "full"], error },
        { outcome: "success", modes: ["recent"] },
        { outcome: "success", modes: ["recent"] },
        { outcome: "failed", modes: ["recent", "full"], error },
        { outcome: "success", modes: ["recent"] },
      ])
    })
  })
})
