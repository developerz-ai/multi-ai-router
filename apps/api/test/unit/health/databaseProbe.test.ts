import { describe, expect, test } from "bun:test"
import type { DatabaseHandle } from "@multi-ai-router/db"
import { createLogger } from "../../../src/logging/logger"
import { createDatabaseProbe } from "../../../src/services/health/databaseProbe"

const silent = createLogger({ level: "error", write: () => {} })

/** A `sql` tag whose every query hangs until cancelled or answered, counting both. */
function wedged(statementTimeoutMs = 40) {
  const counts = { queries: 0, cancels: 0 }
  let answer: () => void = () => {}
  const tag = () => {
    counts.queries++
    let reject: (error: Error) => void = () => {}
    const pending = new Promise<unknown[]>((resolve, fail) => {
      answer = () => resolve([])
      reject = fail
    })
    return Object.assign(pending, {
      cancel: async () => {
        counts.cancels++
        reject(new Error("cancelled"))
      },
    })
  }
  const sql = Object.assign(tag, {
    options: { connection: { statement_timeout: statementTimeoutMs } },
  }) as unknown as DatabaseHandle["sql"]
  return { handle: { sql }, counts, answer: () => answer() }
}

// Plan 101, 03.10: a timed-out `select 1` stayed queued on the pool requests share.
describe("createDatabaseProbe against a wedged database", () => {
  // The driver pipelines it between other statements, and a cancel hits whichever one is running.
  test("a timed-out probe is cancelled only once no statement ahead of it can be running", async () => {
    const { handle, counts } = wedged()
    const probe = createDatabaseProbe({ handle, log: silent, timeoutMs: 10 })
    expect(await probe()).toBe(false)
    expect(counts).toEqual({ queries: 1, cancels: 0 })
    await Bun.sleep(80)
    expect(counts).toEqual({ queries: 1, cancels: 1 })
  })

  test("one answered late, behind a slow statement, is never cancelled", async () => {
    const { handle, counts, answer } = wedged()
    const probe = createDatabaseProbe({ handle, log: silent, timeoutMs: 10 })
    expect(await probe()).toBe(false)
    answer()
    await Bun.sleep(80)
    expect(counts.cancels).toBe(0)
  })

  test("without a statement timeout there is no such moment, so it is never cancelled", async () => {
    const { handle, counts } = wedged(0)
    const probe = createDatabaseProbe({ handle, log: silent, timeoutMs: 10 })
    expect(await probe()).toBe(false)
    await Bun.sleep(40)
    expect(counts.cancels).toBe(0)
  })

  test("concurrent polls share one query", async () => {
    const { handle, counts } = wedged()
    const probe = createDatabaseProbe({ handle, log: silent, timeoutMs: 10 })
    const results = await Promise.all([probe(), probe(), probe()])
    expect(results).toEqual([false, false, false])
    expect(counts.queries).toBe(1)
    expect(await probe()).toBe(false)
    expect(counts.queries).toBe(2)
  })
})
