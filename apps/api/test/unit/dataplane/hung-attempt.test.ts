import { describe, expect, test } from "bun:test"
import { createHealthStore, planCandidates } from "../../../src/services/dataplane"
import type { AttemptOutcome } from "../../../src/services/dataplane/attempt"
import type { ChainContext } from "../../../src/services/dataplane/chain"
import { recordChainFailure } from "../../../src/services/dataplane/chain-recovery"
import { accountHealthFacts } from "../../../src/services/dataplane/health-observation"
import { selectionFor, unansweredBy } from "../../../src/services/dataplane/hung-attempt"
import { createRelayHealth } from "../../../src/services/dataplane/relay-health"
import type { RelayVerdict } from "../../../src/services/dataplane/relay-terminal"
import type { UpstreamOperation } from "../../../src/services/dataplane/types"
import type { AttemptFailure } from "../../../src/services/routing"
import { candidate } from "../routing/fixtures"
import { account, catalog, clock, NOW, subscriptionAccount } from "./fixtures"

/** Whose silence it was: the model's, on inference over HTTP; the account's in every other case. */

const TIMEOUT: AttemptFailure = { kind: "timeout", message: "no answer" }

function attempt(
  options: {
    readonly halfOpen?: boolean
    readonly operation?: UpstreamOperation
    readonly subscription?: boolean
  } = {},
) {
  const upstream = options.subscription === true ? subscriptionAccount("a") : account("a")
  const health = createHealthStore({ jitter: () => 0 })
  const observation = health.captureAttempt("a", accountHealthFacts(upstream))
  const servable = planCandidates(
    [candidate(upstream.snapshot, 0, { halfOpen: options.halfOpen ?? false, upstreamModel: "m" })],
    catalog([upstream]),
    "anthropic",
  ).servable[0]
  if (servable === undefined) throw new Error("missing servable account")
  const time = clock()
  const runtime = { health, clock: time, operation: options.operation ?? "messages" }
  const ctx = { runtime, log: undefined } as unknown as ChainContext
  const fail = (failure: AttemptFailure) =>
    recordChainFailure(
      ctx,
      servable,
      {
        kind: "failure",
        failure,
        classification: null,
        rateLimit: null,
        upstream: null,
      } as Extract<AttemptOutcome, { kind: "failure" }>,
      NOW,
      observation,
      undefined,
    )
  const relay = () =>
    createRelayHealth(ctx, servable, {
      startedAt: NOW,
      started: 0,
      upstreamMs: 0,
      upstreamStarted: 0,
      observation,
    })
  return {
    fail,
    relay,
    wait: (ms: number) => time.advance(ms),
    /** Strikes on the pair, then on the account. */
    strikes: () => [
      health.stateOf("a").hungModels?.get("m")?.strikes ?? 0,
      health.stateOf("a").breaker.consecutiveFailures,
    ],
  }
}

describe("a failed attempt with no response byte", () => {
  test("is the model's, and leaves the account's streak alone", () => {
    const one = attempt()
    one.fail(TIMEOUT)
    expect(one.strikes()).toEqual([1, 0])
  })

  test("on an account already on trial is both: the account still owes a verdict", () => {
    const probe = attempt({ halfOpen: true })
    probe.fail(TIMEOUT)
    expect(probe.strikes()).toEqual([1, 1])
  })

  test("of a token count or an embedding is the account's, as before", () => {
    for (const operation of ["count-tokens", "embeddings"] as const) {
      const other = attempt({ operation })
      other.fail(TIMEOUT)
      expect(other.strikes()).toEqual([0, 1])
    }
  })

  test("of a Claude subscription is the account's: the silence is its own process or session", () => {
    const seat = attempt({ subscription: true })
    seat.fail(TIMEOUT)
    expect(seat.strikes()).toEqual([0, 1])
  })

  test("a connection that failed is no silence: the account's, as before", () => {
    const reset = attempt()
    reset.fail({ kind: "connection", message: "reset" })
    expect(reset.strikes()).toEqual([0, 1])
  })
})

describe("a committed stream", () => {
  const timedOut: RelayVerdict = {
    outcome: "upstream_timeout",
    errorClass: "upstream_timeout",
    failure: TIMEOUT,
    recovery: "failed",
  }

  test("that sent headers and never a byte is the model's", () => {
    const silent = attempt()
    silent.relay().settle(timedOut, false)
    expect(silent.strikes()).toEqual([1, 0])
  })

  test("that stalled after a byte is the account's, as before", () => {
    const stalled = attempt()
    stalled.relay().settle(timedOut, true)
    expect(stalled.strikes()).toEqual([0, 1])
  })

  test("left by its client with no byte sent is the model's only after a long wait", () => {
    const gone: RelayVerdict = {
      outcome: "client_error",
      errorClass: "client_cancelled",
      failure: null,
      recovery: "abandoned",
    }
    const left = (waitedMs: number, heard: boolean) => {
      const one = attempt()
      const stream = one.relay()
      one.wait(waitedMs)
      stream.settle(gone, heard)
      return one.strikes()
    }
    expect(left(60_000, false)).toEqual([1, 0])
    expect(left(59_999, false)).toEqual([0, 0])
    expect(left(60_000, true)).toEqual([0, 0])
  })

  test("ended by the router's own shutdown says nothing about the model", () => {
    const one = attempt()
    const stream = one.relay()
    one.wait(120_000)
    stream.settle(
      {
        outcome: "router_error",
        errorClass: "router_shutdown",
        failure: null,
        recovery: "uncertain",
      },
      false,
    )
    expect(one.strikes()).toEqual([0, 0])
  })

  const clean: RelayVerdict = {
    outcome: "success",
    errorClass: null,
    failure: null,
    recovery: "succeeded",
  }

  test("forgives the pair at its first output, and only then: its end is old news", () => {
    const one = attempt()
    one.fail(TIMEOUT)
    const long = one.relay()
    long.firstOutput()
    expect(one.strikes()).toEqual([0, 0])
    one.fail(TIMEOUT)
    long.settle(clean, true)
    expect(one.strikes()).toEqual([1, 0])
  })

  test("with no output frame to see, as in a JSON answer, forgives it when it ends", () => {
    const one = attempt()
    one.fail(TIMEOUT)
    one.relay().settle(clean, true)
    expect(one.strikes()).toEqual([0, 0])
  })
})

test("only a gateway's own timeout reads as silence, never another 5xx or a wall in a 2xx", () => {
  const status = (code: number, gatewayMs?: number): AttemptFailure => ({
    kind: "server-error",
    status: code,
    message: "x",
    ...(gatewayMs === undefined ? {} : { gatewayMs }),
  })
  expect(unansweredBy(status(504, 302_000))).toEqual({ waitedMs: 302_000 })
  expect(unansweredBy(status(503, 302_000))).toBeNull()
  expect(unansweredBy(status(504))).toBeNull()
  expect(unansweredBy({ kind: "rate-limited", status: 429, message: "x" })).toBeNull()
})

test("only inference is selected around a hold, and every other option stands for all", () => {
  const options = { billingRule: () => "refused", quotaSpentThreshold: 0.5 }
  expect(selectionFor("messages", options)).toEqual(options)
  for (const operation of ["count-tokens", "embeddings"] as const)
    expect(selectionFor(operation, options)).toEqual({ ...options, ignoreHungModels: true })
})
