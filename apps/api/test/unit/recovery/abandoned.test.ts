import { describe, expect, test } from "bun:test"
import { createRecoveryCoordinator } from "../../../src/services/recovery/coordinator"
import type { RecoveryOutcome, RecoveryRepository } from "../../../src/services/recovery/types"
import { fixture } from "./fixtures"

/**
 * A client that leaves mid-probe says nothing about the account, so the account must not pay for it
 * with the recovery cooldown. Clients that keep leaving must not become a probe storm either.
 */
const INTERVAL_MS = 250
const COOLDOWN_MS = 30_000

function abandonedWorld() {
  const f = fixture()
  const written: { state: string; cooldownMs: number }[] = []
  let failures = 0
  const outcome: RecoveryRepository["outcome"] = async (input) => {
    if (failures > 0) {
      failures--
      throw new Error("DB unavailable")
    }
    written.push({ state: input.state, cooldownMs: input.cooldownMs })
    return f.state()
  }
  const coordinator = createRecoveryCoordinator({
    ...f.deps,
    config: { ...f.deps.config, intervalMs: INTERVAL_MS, cooldownMs: COOLDOWN_MS },
    repository: { ...f.deps.repository, outcome },
  })
  let permits = 0
  const settle = async (state: RecoveryOutcome["state"], ticks = 1) => {
    const permit = `permit-${++permits}`
    coordinator.recordOutcome({
      accountId: "account",
      generation: permit,
      permitId: permit,
      ownershipEpoch: 1,
      expected: { lifecycleVersion: 1, authMaterial: "cipher", status: "active" },
      state,
    })
    for (let i = 0; i < ticks; i++) await coordinator.tick()
    return written.at(-1)
  }
  return {
    settle,
    written,
    advance: f.advance,
    forget: () => coordinator.forget("account"),
    failWrites: (count: number) => {
      failures = count
    },
  }
}

describe("a recovery probe whose client left", () => {
  test("is stored uncertain and lets the next generation start at once", async () => {
    const w = abandonedWorld()
    expect(await w.settle("abandoned")).toEqual({ state: "uncertain", cooldownMs: 1 })
  })

  test("backs off while clients keep leaving, up to the recovery cooldown", async () => {
    const w = abandonedWorld()
    for (let i = 0; i < 10; i++) await w.settle("abandoned")

    expect(w.written.map((row) => row.cooldownMs)).toEqual([
      1, 250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ])
  })

  for (const verdict of ["succeeded", "failed"] as const) {
    test(`starts over after one ${verdict} verdict`, async () => {
      const w = abandonedWorld()
      for (let i = 0; i < 4; i++) await w.settle("abandoned")
      expect(await w.settle(verdict)).toEqual({ state: verdict, cooldownMs: COOLDOWN_MS })
      expect((await w.settle("abandoned"))?.cooldownMs).toBe(1)
    })
  }

  test("an ordinary uncertain outcome keeps the recovery cooldown and is no verdict", async () => {
    const w = abandonedWorld()
    await w.settle("abandoned")
    expect((await w.settle("uncertain"))?.cooldownMs).toBe(COOLDOWN_MS)
    expect((await w.settle("abandoned"))?.cooldownMs).toBe(INTERVAL_MS)
  })

  test("a probe the router took back is stored uncertain, reopens at once and counts as no leaver", async () => {
    const w = abandonedWorld()
    for (let i = 0; i < 3; i++)
      expect(await w.settle("yielded")).toEqual({ state: "uncertain", cooldownMs: 1 })
    expect((await w.settle("abandoned"))?.cooldownMs).toBe(1)
    await w.settle("yielded")
    expect((await w.settle("abandoned"))?.cooldownMs).toBe(INTERVAL_MS)
  })

  test("a quiet recovery cooldown ends the run, so an old one never delays a new client", async () => {
    const w = abandonedWorld()
    for (let i = 0; i < 4; i++) await w.settle("abandoned")
    w.advance(COOLDOWN_MS * 2)
    expect((await w.settle("abandoned"))?.cooldownMs).toBe(1)
  })

  test("a write the database refused is retried as the same probe, not counted twice", async () => {
    const w = abandonedWorld()
    w.failWrites(2)
    expect((await w.settle("abandoned", 3))?.cooldownMs).toBe(1)
    expect((await w.settle("abandoned"))?.cooldownMs).toBe(INTERVAL_MS)
  })

  test("an account removed and re-added starts over", async () => {
    const w = abandonedWorld()
    for (let i = 0; i < 3; i++) await w.settle("abandoned")
    w.forget()
    expect((await w.settle("abandoned"))?.cooldownMs).toBe(1)
  })
})
