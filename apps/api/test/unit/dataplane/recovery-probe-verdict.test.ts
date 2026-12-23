import { describe, expect, test } from "bun:test"
import type { ProviderId } from "@multi-ai-router/core"
import { createHealthStore } from "../../../src/services/dataplane"
import { accountHealthFacts } from "../../../src/services/dataplane/health-observation"
import type { RecoveryProbeResult } from "../../../src/services/dataplane/recovery-probe"
import type { ProbeModel } from "../../../src/services/dataplane/recovery-probe-model"
import { settleProbe } from "../../../src/services/dataplane/recovery-probe-verdict"
import { account, NOW } from "./fixtures"

type FailureKind = Extract<RecoveryProbeResult, { kind: "answered" }>["failureKind"]

function settled(input: {
  others: ProbeModel["others"]
  failureKind?: FailureKind
  ok?: boolean
  gaveWay?: boolean
  provider?: ProviderId
}) {
  const upstream = account("a", { provider: input.provider ?? "zai" })
  const health = createHealthStore({ jitter: () => 0 })
  const observation = health.captureAttempt("a", accountHealthFacts(upstream))
  const finished: string[] = []
  const outcome = settleProbe(
    { health, now: () => NOW },
    upstream,
    { designated: true, started: () => true, finish: (state) => void finished.push(state) },
    observation,
    { model: "asked", source: "declared", others: input.others },
    {
      kind: "answered",
      ok: input.ok ?? false,
      message: "",
      ...(input.failureKind === undefined ? {} : { failureKind: input.failureKind }),
    },
    input.gaveWay ?? false,
  )
  const { breaker } = health.stateOf("a")
  return {
    outcome,
    finished,
    strikes: breaker.consecutiveFailures,
    status: breaker.status,
    failed: health.probeHistory("a").failed.map(({ model }) => model),
  }
}

describe("what one failed probe says about the account", () => {
  // A timeout and a broken connection carry no failure kind: nothing answered to classify.
  for (const failureKind of [
    undefined,
    "server-error",
    "overloaded",
    "model-unsupported",
  ] as const) {
    test(`${failureKind ?? "timeout"}: nothing while another model is untried`, () => {
      expect(settled({ others: "untried", failureKind })).toEqual({
        outcome: "settled",
        finished: ["yielded"],
        strikes: 0,
        status: "active",
        failed: ["asked"],
      })
    })
  }

  test("a timeout with no other model left is the account's: one strike, and it cools", () => {
    expect(settled({ others: "failed" })).toMatchObject({
      finished: ["failed"],
      strikes: 1,
      status: "cooling_down",
    })
  })

  test("a refused ping never strikes, and ends the probing once every model refused it", () => {
    const refusal = { failureKind: "model-unsupported", strikes: 0 } as const
    expect(settled({ others: "refused", ...refusal })).toMatchObject({
      outcome: "unprobeable",
      finished: ["uncertain"],
      strikes: 0,
    })
    expect(settled({ others: "failed", ...refusal })).toMatchObject({
      outcome: "settled",
      finished: ["uncertain"],
      strikes: 0,
    })
  })

  for (const [failureKind, status] of [
    ["credits-exhausted", "exhausted"],
    ["rate-limited", "cooling_down"],
  ] as const) {
    test(`${failureKind} is the account's whatever model was asked`, () => {
      expect(settled({ others: "untried", failureKind })).toMatchObject({
        finished: ["failed"],
        status,
        failed: [],
      })
    })
  }

  test("a limit the provider keeps per model is that model's", () => {
    expect(
      settled({ others: "untried", failureKind: "rate-limited", provider: "nvidia" }),
    ).toMatchObject({ finished: ["yielded"], status: "active", failed: ["asked"] })
  })

  test("cut short for a client: the permit goes back and the model is not blamed", () => {
    expect(settled({ others: "failed", gaveWay: true })).toMatchObject({
      finished: ["yielded"],
      strikes: 0,
      failed: [],
    })
  })

  for (const failureKind of ["credits-exhausted", "auth", "rate-limited"] as const) {
    test(`${failureKind} that beat the cut still leaves the account out of rotation`, () => {
      expect(settled({ others: "untried", failureKind, gaveWay: true })).toMatchObject({
        outcome: "settled",
        finished: ["failed"],
        strikes: 1,
      })
    })
  }

  test("an answer that beat the cut is still an answer", () => {
    expect(settled({ others: "failed", ok: true, gaveWay: true }).finished).toEqual(["succeeded"])
  })
})
