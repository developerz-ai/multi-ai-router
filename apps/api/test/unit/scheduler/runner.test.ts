import { describe, expect, test } from "bun:test"
import type { ScheduledTask } from "../../../src/scheduler"
import { createScheduler } from "../../../src/scheduler"
import {
  alwaysContended,
  alwaysFree,
  clock,
  memoryTaskRepository,
  NOW,
  silentLogger,
} from "./fixtures"

/**
 * The runner is the one place lock contention, the clock, and a task's own
 * throw all meet — see `src/scheduler/runner.ts`'s doc block for the three
 * properties it exists to guarantee. Every test here drives it through
 * `runNow`, the same deterministic tick trigger production exposes as
 * "run now" — real timers only enter the one test that is specifically about
 * self-rescheduling.
 */

function task(overrides: Partial<ScheduledTask> & Pick<ScheduledTask, "run">): ScheduledTask {
  return { name: "janitor_sweep", intervalMs: 60_000, ...overrides }
}

describe("lock contention", () => {
  test("a lock that never frees skips the tick and writes nothing", async () => {
    const repo = memoryTaskRepository()
    let calls = 0
    const t = task({
      run: async () => {
        calls += 1
        return { outcome: "success", itemsProcessed: 1 }
      },
    })
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysContended(),
      jitterFraction: 0,
    })

    const result = await scheduler.runNow(t.name)

    expect(result.status).toBe("skipped_locked")
    expect(result.itemsProcessed).toBe(0)
    expect(calls).toBe(0)
    expect(repo.rows).toHaveLength(0)
  })
})

describe("the injected clock", () => {
  test("stamps the run row and the duration, not the wall clock", async () => {
    const repo = memoryTaskRepository()
    const driven = clock(NOW)
    let observedNow: Date | undefined
    const t = task({
      run: async ({ now }) => {
        observedNow = now
        driven.advance(2_000)
        return { outcome: "success", itemsProcessed: 3 }
      },
    })
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
      now: driven.now,
    })

    const result = await scheduler.runNow(t.name)

    expect(observedNow).toEqual(NOW)
    expect(result.status).toBe("success")
    expect(result.durationMs).toBe(2_000)
    expect(repo.rows).toHaveLength(1)
    expect(repo.rows[0]?.startedAt).toEqual(NOW)
    expect(repo.rows[0]?.finishedAt).toEqual(driven.now())
  })
})

describe("a throwing task", () => {
  test("is recorded failed instead of escaping the tick", async () => {
    const repo = memoryTaskRepository()
    const t = task({
      run: async () => {
        throw new Error("boom")
      },
    })
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    const result = await scheduler.runNow(t.name)

    expect(result.status).toBe("failed")
    expect(result.error).toBe("boom")
    expect(repo.rows).toHaveLength(1)
    expect(repo.rows[0]?.outcome).toBe("failed")
  })

  test("persists the cause chain innermost first — the statement never crowds out the reason", async () => {
    // The audited failure: a drizzle wrapper whose message is 500 chars of statement text filled
    // the front-anchored budget on its own, and the driver's complaint one `cause` down — with a
    // credential in it, here — was discarded entirely.
    const repo = memoryTaskRepository()
    const t = task({
      run: async () => {
        throw new Error(`Failed query: insert into "usage_records" ${"$1, ".repeat(500)}`, {
          cause: new Error("connect failed: postgres://router:s3cret-pw@db.internal:5432/router"),
        })
      },
    })
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    const result = await scheduler.runNow(t.name)

    const persisted = repo.rows[0]?.error ?? ""
    expect(persisted).toStartWith("connect failed:")
    expect(persisted).toContain("Failed query")
    expect(persisted).not.toContain("s3cret-pw")
    expect(persisted.length).toBeLessThanOrEqual(500)
    expect(result.error).toStartWith("connect failed:")
  })

  test("still reschedules the next tick after failing", async () => {
    const repo = memoryTaskRepository()
    let calls = 0
    let resolveSecondCall: () => void = () => undefined
    const secondCall = new Promise<void>((resolve) => {
      resolveSecondCall = resolve
    })
    const t: ScheduledTask = {
      name: "janitor_sweep",
      // Real timers, deliberately: this is the one test asserting the timer
      // callback re-arms itself, not just that one tick's outcome is right.
      intervalMs: 15,
      run: async () => {
        calls += 1
        if (calls === 1) throw new Error("boom")
        resolveSecondCall()
        return { outcome: "success", itemsProcessed: 0 }
      },
    }
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    scheduler.start()
    try {
      await Promise.race([
        secondCall,
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("second tick never fired")), 2_000)
        }),
      ])
    } finally {
      await scheduler.stop()
    }

    expect(calls).toBeGreaterThanOrEqual(2)
    const outcomes = repo.rows
      .filter((row) => row.task === "janitor_sweep")
      .map((row) => row.outcome)
    expect(outcomes[0]).toBe("failed")
    expect(outcomes[1]).toBe("success")
  })
})

describe("one tick at a time", () => {
  test("two runNow calls for the same task share the in-flight tick", async () => {
    const repo = memoryTaskRepository()
    let calls = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const t = task({
      run: async () => {
        calls += 1
        await gate
        return { outcome: "success", itemsProcessed: 5 }
      },
    })
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    const first = scheduler.runNow(t.name)
    const second = scheduler.runNow(t.name)
    release()
    const [a, b] = await Promise.all([first, second])

    expect(calls).toBe(1)
    expect(a).toEqual(b)
    expect(repo.rows).toHaveLength(1)
  })

  test("runNow rejects a task name nothing registered", () => {
    const scheduler = createScheduler({
      tasks: [],
      repo: memoryTaskRepository(),
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    expect(() => scheduler.runNow("janitor_sweep")).toThrow(/no task named/)
  })
})

describe("the bookkeeping itself failing", () => {
  test("a lock/repo failure is reported failed without crashing the tick", async () => {
    const t = task({ run: async () => ({ outcome: "success", itemsProcessed: 1 }) })
    const scheduler = createScheduler({
      tasks: [t],
      repo: memoryTaskRepository(),
      logger: silentLogger(),
      lock: async () => {
        throw new Error("connection reset")
      },
      jitterFraction: 0,
    })

    const result = await scheduler.runNow(t.name)

    expect(result.status).toBe("failed")
    expect(result.error).toBe("connection reset")
  })
})

/**
 * `startupDelayMs` — the first gap only.
 *
 * It exists for one kind of task: the one whose output someone can see missing. A sweep that only
 * deletes rows can wait a full interval for its first tick because nothing is looking; a sweep that
 * populates `GET /v1/catalog` cannot, because an hour of `data: []` after a fresh deploy is
 * indistinguishable from a broken endpoint.
 *
 * Both halves are asserted, because the dangerous mistake is the second one: a task that kept using
 * the startup delay as its interval would run on a cadence nobody configured, and for a sweep that
 * makes outbound requests that is a self-inflicted rate problem rather than a cosmetic bug.
 */
describe("the first tick", () => {
  test("waits a full interval by default", async () => {
    const repo = memoryTaskRepository()
    let calls = 0
    const scheduler = createScheduler({
      tasks: [
        task({
          intervalMs: 5_000,
          run: async () => {
            calls += 1
            return { outcome: "success", itemsProcessed: 0 }
          },
        }),
      ],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    scheduler.start()
    // Well inside a five-second interval: a task with no startup delay must not have run.
    await new Promise((resolve) => setTimeout(resolve, 60))
    await scheduler.stop()

    expect(calls).toBe(0)
  })

  test("comes early when the task asks, and the interval takes over after it", async () => {
    const repo = memoryTaskRepository()
    const calls: number[] = []
    const started = Date.now()
    let resolveSecond: () => void = () => undefined
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve
    })

    // The two delays have to be far apart for the assertions to tell them apart, and the room
    // between them has to be far wider than the machine's slack. A 40 ms interval under a 30 ms
    // bound left 25 ms of headroom for the event loop, and a loaded box spent it: the 5 ms startup
    // timer came back 43 ms late, and the test failed on the clock instead of on the runner's
    // choice. One second against a 5 ms startup delay keeps the same discrimination with two
    // orders of magnitude to spare.
    const intervalMs = 1_000
    const startupDelayMs = 5
    // Three quarters of the interval: a first tick armed with the interval fails this bound, and
    // the gap to the second tick — which must be the interval — clears it.
    const intervalBound = Math.floor((intervalMs * 3) / 4)

    const scheduler = createScheduler({
      // Real timers: the point is which delay the runner armed, which no stub can show.
      tasks: [
        task({
          intervalMs,
          startupDelayMs,
          run: async () => {
            calls.push(Date.now() - started)
            if (calls.length === 2) resolveSecond()
            return { outcome: "success", itemsProcessed: 0 }
          },
        }),
      ],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    scheduler.start()
    try {
      await Promise.race([
        second,
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("the second tick never fired")), 5_000)
        }),
      ])
    } finally {
      await scheduler.stop()
    }

    // First tick on the startup delay, not the interval.
    expect(calls[0]).toBeLessThan(intervalBound)
    // Second on the interval: the startup delay describes the first gap and nothing after it.
    expect((calls[1] ?? 0) - (calls[0] ?? 0)).toBeGreaterThanOrEqual(intervalBound)
  })
})

/**
 * A restart must not reset a long interval.
 *
 * The bug this pins cost three production subscriptions on 2026-09-06. `idle_account_probe` runs on
 * a 24-hour timer; the pod restarts more often than that; and because the first gap was measured
 * from process start rather than from the last recorded run, the sweep meant to notice a dying
 * credential had run **zero** times in a ten-hour-old pod. It was armed, reported as scheduled, and
 * never fired — the worst shape a safety net can take.
 *
 * `ScheduledTaskRun` already recorded every run. The scheduler simply never read what it wrote.
 */
describe("the first tick after a restart", () => {
  test("runs immediately when the interval already elapsed while the process was down", async () => {
    const repo = memoryTaskRepository()
    // A run that started well over an interval ago and finished.
    repo.rows.push({
      id: crypto.randomUUID(),
      task: "janitor_sweep",
      startedAt: new Date(Date.now() - 10_000),
      finishedAt: new Date(Date.now() - 9_000),
      outcome: "success",
      itemsProcessed: 0,
      error: null,
    })

    let calls = 0
    const scheduler = createScheduler({
      tasks: [
        task({
          name: "janitor_sweep",
          intervalMs: 5_000,
          run: async () => {
            calls += 1
            return { outcome: "success", itemsProcessed: 0 }
          },
        }),
      ],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    scheduler.start()
    // A generous window on purpose: the tick is due the moment the process came back, and a busy
    // box delays timers — the window has to outlast the machine, not measure it.
    await new Promise((resolve) => setTimeout(resolve, 250))
    await scheduler.stop()

    // Due the moment the process came back, not five seconds later — and emphatically not never.
    expect(calls).toBe(1)
  })

  test("spreads an overdue task over the jitter band instead of firing in the same millisecond", async () => {
    const repo = memoryTaskRepository()
    repo.rows.push({
      id: crypto.randomUUID(),
      task: "janitor_sweep",
      startedAt: new Date(Date.now() - 10_000),
      finishedAt: new Date(Date.now() - 9_000),
      outcome: "success",
      itemsProcessed: 0,
      error: null,
    })
    let calls = 0
    const scheduler = createScheduler({
      tasks: [
        task({
          name: "janitor_sweep",
          intervalMs: 5_000,
          run: async () => {
            calls += 1
            return { outcome: "success", itemsProcessed: 0 }
          },
        }),
      ],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0.5,
      // Upper end of the band: ~2.5 s, well past the observation window.
      random: () => 0.99,
    })
    scheduler.start()
    await new Promise((resolve) => setTimeout(resolve, 250))
    await scheduler.stop()
    expect(calls).toBe(0)
  })

  test("still waits out the remainder when the last run was recent", async () => {
    const repo = memoryTaskRepository()
    repo.rows.push({
      id: crypto.randomUUID(),
      task: "janitor_sweep",
      startedAt: new Date(Date.now() - 50),
      finishedAt: new Date(Date.now() - 40),
      outcome: "success",
      itemsProcessed: 0,
      error: null,
    })

    let calls = 0
    const scheduler = createScheduler({
      tasks: [
        task({
          name: "janitor_sweep",
          intervalMs: 5_000,
          run: async () => {
            calls += 1
            return { outcome: "success", itemsProcessed: 0 }
          },
        }),
      ],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })

    scheduler.start()
    // The remainder of the interval is nearly five seconds; this window only has to outlast the
    // box's jitter to show the sweep did not come round early.
    await new Promise((resolve) => setTimeout(resolve, 250))
    await scheduler.stop()

    // A restart loop must not turn into a sweep loop.
    expect(calls).toBe(0)
  })
})

/** The lock ends with the run, so a second replica's own timer finds it free a moment later. */
describe("a task that runs once per interval", () => {
  const intervalMs = 200

  /** Two replicas on one run table, their timers half an interval apart, for a few intervals. */
  const twoReplicas = async (
    overrides: Partial<ScheduledTask> & Pick<ScheduledTask, "run">,
    jitterFraction = 0,
  ) => {
    const repo = memoryTaskRepository()
    const replica = () =>
      createScheduler({
        tasks: [task({ intervalMs, ...overrides })],
        repo,
        logger: silentLogger(),
        lock: alwaysFree(),
        jitterFraction,
        // Every timer at the short end of its band, where a repeat would come soonest.
        random: () => 0,
      })
    const [first, second] = [replica(), replica()]
    first.start()
    await new Promise((resolve) => setTimeout(resolve, intervalMs / 2))
    second.start()
    await new Promise((resolve) => setTimeout(resolve, intervalMs * 5))
    await Promise.all([first.stop(), second.stop()])
    const starts = repo.rows.map((row) => row.startedAt.getTime())
    return starts.slice(1).map((start, index) => start - (starts[index] ?? 0))
  }

  test("is not repeated by a second replica, and keeps running", async () => {
    const gaps = await twoReplicas({
      oncePerInterval: true,
      run: async () => ({ outcome: "success", itemsProcessed: 1 }),
    })
    expect(gaps.length).toBeGreaterThan(0)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(intervalMs)
  })

  test("is not repeated early by a timer the jitter shortened", async () => {
    const gaps = await twoReplicas(
      {
        oncePerInterval: true,
        run: async () => ({ outcome: "success", itemsProcessed: 1 }),
      },
      0.4,
    )
    expect(gaps.length).toBeGreaterThan(0)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(intervalMs)
  })

  // `partial` is what a shutdown between two accounts records: the rest were never looked at.
  test.each(["failed", "partial"] as const)(
    "is taken over by the other replica when the run ended %s",
    async (outcome) => {
      const gaps = await twoReplicas({
        oncePerInterval: true,
        run: async () => ({ outcome, itemsProcessed: 0 }),
      })
      expect(Math.min(...gaps)).toBeLessThan(intervalMs)
    },
  )

  // Several tasks feed this replica's own memory: skipping one would leave it stale.
  test("is something a task asks for: every other one runs on each replica", async () => {
    const gaps = await twoReplicas({
      run: async () => ({ outcome: "success", itemsProcessed: 1 }),
    })
    expect(Math.min(...gaps)).toBeLessThan(intervalMs)
  })

  test("still runs at once when asked to run now", async () => {
    const repo = memoryTaskRepository()
    const t = task({
      oncePerInterval: true,
      run: async () => ({ outcome: "success", itemsProcessed: 1 }),
    })
    const scheduler = createScheduler({
      tasks: [t],
      repo,
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
    })
    await scheduler.runNow(t.name)
    expect((await scheduler.runNow(t.name)).status).toBe("success")
    expect(repo.rows).toHaveLength(2)
  })
})

/** 07.5: one hung run must not hold the replica's only lock session forever. */
describe("run deadline", () => {
  test("a run that never settles is recorded failed at its deadline and the lock is released", async () => {
    const repo = memoryTaskRepository()
    let held = 0
    const lock = alwaysFree()
    const counting: typeof lock = async (key, work, signal) => {
      held += 1
      try {
        return await lock(key, work, signal)
      } finally {
        held -= 1
      }
    }
    let aborted = false
    const scheduler = createScheduler({
      tasks: [
        task({
          name: "janitor_sweep",
          run: ({ signal }) =>
            new Promise(() => {
              signal.addEventListener("abort", () => {
                aborted = true
              })
            }),
        }),
        task({
          name: "oauth_state_purge",
          run: async () => ({ outcome: "success", itemsProcessed: 0 }),
        }),
      ],
      repo,
      logger: silentLogger(),
      lock: counting,
      jitterFraction: 0,
      maxRunMs: 20,
    })

    const result = await scheduler.runNow("janitor_sweep")
    expect(result.status).toBe("failed")
    expect(result.error).toBe("run exceeded 20 ms")
    expect(aborted).toBe(true)
    expect(held).toBe(0)
    expect(repo.rows.find((row) => row.task === "janitor_sweep")?.outcome).toBe("failed")

    expect((await scheduler.runNow("oauth_state_purge")).status).toBe("success")
    // The next tick of the hung task is a fresh run, not the stuck in-flight one.
    expect((await scheduler.runNow("janitor_sweep")).status).toBe("failed")
    expect(repo.rows.filter((row) => row.task === "janitor_sweep")).toHaveLength(2)
  })

  test("a run inside its deadline is untouched", async () => {
    const scheduler = createScheduler({
      tasks: [task({ run: async () => ({ outcome: "success", itemsProcessed: 3 }) })],
      repo: memoryTaskRepository(),
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
      maxRunMs: 1_000,
    })
    expect(await scheduler.runNow("janitor_sweep")).toMatchObject({
      status: "success",
      itemsProcessed: 3,
    })
  })
})

/** 07.10: the observer's "must not throw" contract is defended, not assumed. */
describe("a throwing onTick", () => {
  test("does not disarm the task's timer", async () => {
    let calls = 0
    let resolveSecond: () => void = () => undefined
    const second = new Promise<void>((resolve) => {
      resolveSecond = resolve
    })
    const scheduler = createScheduler({
      tasks: [
        {
          name: "janitor_sweep",
          intervalMs: 15,
          run: async () => {
            calls += 1
            if (calls === 2) resolveSecond()
            return { outcome: "success", itemsProcessed: 0 }
          },
        },
      ],
      repo: memoryTaskRepository(),
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
      onTick: () => {
        throw new Error("metrics label exploded")
      },
    })
    scheduler.start()
    try {
      await Promise.race([
        second,
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("second tick never fired")), 2_000)
        }),
      ])
    } finally {
      await scheduler.stop()
    }
    expect(calls).toBeGreaterThanOrEqual(2)
  })

  test("runNow still resolves with the tick result", async () => {
    const scheduler = createScheduler({
      tasks: [task({ run: async () => ({ outcome: "success", itemsProcessed: 0 }) })],
      repo: memoryTaskRepository(),
      logger: silentLogger(),
      lock: alwaysFree(),
      jitterFraction: 0,
      onTick: () => {
        throw new Error("boom")
      },
    })
    expect((await scheduler.runNow("janitor_sweep")).status).toBe("success")
  })
})
