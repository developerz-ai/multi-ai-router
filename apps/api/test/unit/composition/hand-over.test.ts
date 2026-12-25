/**
 * What a leaving process does with its Claude accounts once its listener is closed: background work
 * ends first, then each account goes, and what had to stay is released at exit. Which account may go
 * when is proven with the real guardian and leases in `integration/account-hand-over.test.ts`.
 */
import { describe, expect, test } from "bun:test"
import { createDirectoryTurns } from "../../../src/composition/directory-turns"
import { assembleRuntimeLifecycle } from "../../../src/composition/runtime-lifecycle"

function leaving(options: { schedulerFails?: boolean; fails?: boolean; keeps?: string[] } = {}) {
  const calls: string[] = []
  const errors: string[] = []
  const step = (name: string) => async () => void calls.push(name)
  const noop = () => {}
  const store = { refresh: async () => {}, start: noop, stop: noop }
  const writer = { start: noop, stop: async () => {} }
  const turns = createDirectoryTurns()
  const lock = { close: async () => {} }
  const args = [
    {
      logger: { info: noop, warn: noop, error: (message: string) => void errors.push(message) },
      env: { cliOwnership: { replicaLease: { heartbeatMs: 1_000, batchSize: 1 } } },
    },
    { schedulerLock: lock, refreshLock: lock, sdkSessionClaimLock: lock },
    {
      catalog: { ...store, accounts: () => [], pools: () => [] },
      prices: store,
      modelCatalogStore: store,
      recoveryComponents: { coordinator: writer },
      quotaWriter: writer,
      statusWriter: writer,
      breakerWriter: writer,
    },
    {
      replicaLease: {
        closeAdmission: noop,
        stop: async (ended: () => Promise<void>) => {
          await ended().catch(() => void calls.push("leases kept"))
        },
      },
      ownership: {
        closeAdmission: noop,
        handOver: async (given: unknown) => {
          calls.push(given === turns ? "handed over" : "handed over without the turns")
          if (options.fails) throw new Error("the volume did not come free")
          return options.keeps ?? []
        },
        stop: step("released"),
      },
    },
    { usage: writer, unownedAccounts: { check: noop } },
    {
      activeRequests: { closeAdmission: noop, stop: async () => {} },
      directoryTurns: turns,
      closeBackgroundAdmission: noop,
      egressCheckNudge: { stop: noop },
    },
    { connect: { closeAdmission: noop, stop: step("sign-ins ended") } },
    writer,
    {
      start: noop,
      stop: async () => {
        calls.push("scheduler ended")
        if (options.schedulerFails) throw new Error("a task did not end")
      },
    },
  ] as unknown as Parameters<typeof assembleRuntimeLifecycle>
  return { ...assembleRuntimeLifecycle(...args), calls, errors }
}

describe("handing the Claude accounts over", () => {
  test("ends the background work first, once, and leaves nothing for the exit", async () => {
    const runtime = leaving()
    await Promise.all([runtime.handOver(), runtime.handOver()])
    expect(runtime.calls).toEqual(["scheduler ended", "sign-ins ended", "handed over"])
    await runtime.lifecycle.stop()
    expect(runtime.calls).not.toContain("released")
    expect(runtime.errors).toEqual([])
  })

  test("background work that did not end cleanly keeps every lease, and shutdown goes on", async () => {
    const runtime = leaving({ schedulerFails: true })
    await runtime.handOver()
    expect(runtime.calls).not.toContain("handed over")
    expect(runtime.errors).toEqual([
      "claude accounts not handed over early; they are released at exit",
    ])
    await runtime.lifecycle.stop().catch(() => {})
    expect(runtime.calls).toContain("leases kept")
    expect(runtime.calls).not.toContain("released")
  })

  test("what was kept, or could not be handed over, is left to the exit", async () => {
    for (const left of [{ keeps: ["a"] }, { fails: true }]) {
      const runtime = leaving(left)
      await runtime.handOver()
      await runtime.lifecycle.stop()
      expect(runtime.calls.at(-1)).toBe("released")
    }
  })
})
