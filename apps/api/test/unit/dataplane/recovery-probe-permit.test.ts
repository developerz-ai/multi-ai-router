import { describe, expect, test } from "bun:test"
import type { ProviderId } from "@multi-ai-router/core"
import { createHealthStore } from "../../../src/services/dataplane"
import {
  createRecoveryProbe,
  type RecoveryProbeResult,
  type RecoveryProbeSend,
} from "../../../src/services/dataplane/recovery-probe"
import type { AccountSnapshot } from "../../../src/services/routing"
import { account, catalog, NOW } from "./fixtures"

/** The router's own probe over injected timers and transport: one permit per generation, by hand. */
const GRACE_MS = 0
const YIELD_GRACE_MS = 1_000

function world(options: { provider?: ProviderId; send?: RecoveryProbeSend } = {}) {
  const upstream = account("a", { provider: options.provider ?? "zai" })
  const health = createHealthStore({ jitter: () => 0 })
  let generation = 1
  const live = (state: "issued" | "failed" = "issued"): AccountSnapshot => ({
    ...upstream.snapshot,
    recovery: {
      generation: String(generation),
      revision: generation,
      state,
      lifecycleVersion: 0,
      nextAllowedAt: new Date(NOW.getTime() - 1),
      quotaRevisions: {},
      localAvailable: state === "issued",
    },
  })
  const capability = () => ({
    revision: generation,
    accountId: "a",
    generation: String(generation),
    permitId: `permit-${generation}`,
    ownerBootId: "boot",
    ownershipEpoch: 1,
    expected: { lifecycleVersion: 0, authMaterial: null, status: "active" as const },
    quotaRevisions: {},
  })
  const finished: string[] = []
  const hinted: string[] = []
  const delays: number[] = []
  let fire = () => {}
  const probe = createRecoveryProbe({
    access: {
      quotaStaleAfterMs: 1_000,
      catalog: catalog([upstream]),
      currentSnapshot: () => state.snapshot(),
      hint: (id) => void hinted.push(id),
      prepare: () => {
        let started = false
        return {
          designated: true,
          started: () => started,
          beforeUpstreamStart: () => {
            started = true
          },
          finish: (outcome) => void finished.push(outcome),
        }
      },
      forget: () => {},
    },
    accounts: () => [upstream],
    readAccount: () => upstream,
    available: () => capability(),
    issuing: () => true,
    reach: async () => "all",
    health,
    models: { zai: "default" },
    graceMs: GRACE_MS,
    yieldGraceMs: YIELD_GRACE_MS,
    quotaSpentThreshold: 0.95,
    schedule: (work, delayMs) => {
      delays.push(delayMs)
      fire = work
      return () => {}
    },
    now: () => NOW,
    log: { info: () => {}, warn: () => {} },
  })
  const state = { snapshot: live }
  if (options.send !== undefined) probe.attach(options.send)
  return {
    probe,
    health,
    finished,
    hinted,
    delays,
    state,
    live,
    /** Installs the next generation's permit; its grace timer waits for `run`. */
    offer: () => {
      generation++
      probe.offer(capability())
    },
    run: async () => {
      fire()
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
  }
}

/** Answers `result` after a client asked for the permit in the same instant. */
const cutWhileAnswering = (result: RecoveryProbeResult) => {
  let yielded = false
  const w = world({
    send: async ({ startGuard }) => {
      await startGuard()
      yielded = w.probe.yieldTo("a")
      return result
    },
  })
  return { w, yielded: () => yielded }
}

describe("a permit given back to a waiting client", () => {
  test("is held for that client, once", async () => {
    const { w, yielded } = cutWhileAnswering({ kind: "answered", ok: false, message: "aborted" })
    w.offer()
    await w.run()
    expect(yielded()).toBe(true)
    expect(w.finished).toEqual(["yielded"])
    w.offer()
    w.offer()
    expect(w.delays).toEqual([GRACE_MS, YIELD_GRACE_MS, GRACE_MS])
  })

  for (const [name, result] of [
    ["a success", { kind: "answered", ok: true, message: "" }],
    [
      "a drained balance",
      { kind: "answered", ok: false, failureKind: "credits-exhausted", message: "402" },
    ],
  ] as const) {
    test(`${name} that beat the cut leaves no wait behind for the next probe`, async () => {
      const { w, yielded } = cutWhileAnswering(result)
      w.offer()
      await w.run()
      expect(yielded()).toBe(true)
      expect(w.finished).toEqual([result.ok ? "succeeded" : "failed"])
      w.offer()
      expect(w.delays).toEqual([GRACE_MS, GRACE_MS])
    })
  }
})

test("a ping every model refused stops the probes only until the account answers a request", async () => {
  const w = world({
    send: async ({ startGuard }) => {
      await startGuard()
      return { kind: "answered", ok: false, failureKind: "model-unsupported", message: "404" }
    },
  })
  w.offer()
  await w.run()
  expect(w.finished).toEqual(["uncertain"])
  w.state.snapshot = () => w.live("failed")
  w.offer()
  await w.probe.reopen()
  expect(w.delays).toEqual([GRACE_MS])
  expect(w.hinted).toEqual([])

  // A client's own model served here, so there is one to ask when the account cools again.
  w.health.completionAnswered("a", "served")
  await w.probe.reopen()
  expect(w.hinted).toEqual(["a"])
  w.offer()
  expect(w.delays).toEqual([GRACE_MS, GRACE_MS])
})

test("an account known only by the model that last answered is reopened without a client", async () => {
  const w = world({ provider: "openrouter", send: async () => ({ kind: "declined" }) })
  w.state.snapshot = () => w.live("failed")
  await w.probe.reopen()
  expect(w.hinted).toEqual([])

  w.health.completionAnswered("a", "served")
  await w.probe.reopen()
  expect(w.hinted).toEqual(["a"])
})
