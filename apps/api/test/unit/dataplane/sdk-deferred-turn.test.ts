/**
 * The lineage turn a direct-HTTP attempt carries: nothing happens until its SDK fallback asks, and
 * then the attempt owns the turn's whole lifecycle as if it had prepared it up front.
 */
import { describe, expect, test } from "bun:test"
import type { SessionPlan, SessionTurn } from "../../../src/providers"
import { deferredTurn, NO_SESSION } from "../../../src/services/dataplane/sdk-deferred-turn"

const RESUME: SessionPlan = {
  kind: "resume",
  sdkSessionId: "sdk-1",
  lineage: "continuation",
  deltaFrom: 2,
}

interface FakeTurn extends SessionTurn {
  readonly remembered: string[]
  readonly released: (string | undefined)[]
}

function fakeTurn(
  plan: SessionPlan,
  prepared?: () => Promise<SessionTurn>,
  onRelease?: () => void,
): FakeTurn {
  const remembered: string[] = []
  const released: (string | undefined)[] = []
  const turn: FakeTurn = {
    plan,
    remembered,
    released,
    prepare: () => prepared?.() ?? Promise.resolve(turn),
    remember: (id) => remembered.push(id),
    release: (outcome) => {
      released.push(outcome)
      onRelease?.()
    },
  }
  return turn
}

function harness(resolved: SessionTurn) {
  const calls: string[] = []
  const turn = deferredTurn({
    hydrate: async () => {
      calls.push("hydrate")
    },
    resolve: () => {
      calls.push("resolve")
      return resolved
    },
  })
  return { turn, calls }
}

describe("a deferred lineage turn", () => {
  test("release before take is a no-op, and a later take resolves nothing", async () => {
    const resolved = fakeTurn(RESUME)
    const { turn, calls } = harness(resolved)
    turn.release("failed")
    expect(await turn.take()).toBe(NO_SESSION)
    expect(calls).toEqual(["hydrate"])
    expect(resolved.released).toEqual([])
    expect(turn.plan).toEqual(NO_SESSION.plan)
  })

  test("an aborted take claims nothing", async () => {
    const resolved = fakeTurn(RESUME)
    const { turn, calls } = harness(resolved)
    const abort = new AbortController()
    abort.abort(new Error("client went away"))
    expect(await turn.take(abort.signal)).toBe(NO_SESSION)
    expect(calls).toEqual(["hydrate"])
  })

  test("remember before take is a no-op; after it reaches the prepared turn", async () => {
    const resolved = fakeTurn(RESUME)
    const { turn } = harness(resolved)
    turn.remember("early")
    await turn.take()
    turn.remember("sdk-2", "uuid-2")
    expect(resolved.remembered).toEqual(["sdk-2"])
  })

  test("take is memoized: two takes resolve once and share one turn", async () => {
    const resolved = fakeTurn(RESUME)
    const { turn, calls } = harness(resolved)
    const [first, second] = await Promise.all([turn.take(), turn.take()])
    expect(first).toBe(resolved)
    expect(second).toBe(resolved)
    expect(await turn.take()).toBe(resolved)
    expect(calls).toEqual(["hydrate", "resolve"])
  })

  test("plan reads fresh before take and the taken plan after", async () => {
    const carryFailed = fakeTurn({ kind: "fresh", reason: "carry-failed" })
    const { turn } = harness(fakeTurn(RESUME, () => Promise.resolve(carryFailed)))
    expect(turn.plan).toEqual({ kind: "fresh", reason: "no-session" })
    await turn.take()
    // The plan that launched, not the one resolved: eviction and `sessionCarried` read this.
    expect(turn.plan).toEqual({ kind: "fresh", reason: "carry-failed" })
    expect(await turn.prepare()).toBe(turn)
  })

  test("release reaches the prepared turn first, then the resolved one", async () => {
    // The prepared turn is the one that remembered, and a failed turn withdraws that only while
    // the conversation's claim is held. The resolved turn's release hands the claim back.
    const order: string[] = []
    const prepared = fakeTurn({ kind: "fresh", reason: "carry-failed" }, undefined, () =>
      order.push("prepared"),
    )
    const resolved = fakeTurn(
      RESUME,
      () => Promise.resolve(prepared),
      () => order.push("resolved"),
    )
    const { turn } = harness(resolved)
    await turn.take()
    turn.release("failed")
    expect(resolved.released).toEqual(["failed"])
    expect(prepared.released).toEqual(["failed"])
    expect(order).toEqual(["prepared", "resolved"])
  })

  test("release while prepare is pending hands the prepared turn back once it lands", async () => {
    const prepared = fakeTurn(RESUME)
    let land: (turn: SessionTurn) => void = () => {}
    const resolved = fakeTurn(
      RESUME,
      () =>
        new Promise<SessionTurn>((resolve) => {
          land = resolve
        }),
    )
    const { turn } = harness(resolved)
    const taking = turn.take()
    // Let hydrate settle and resolve() run, so the lease is pending.
    await new Promise((resolve) => setTimeout(resolve, 0))
    turn.release()
    expect(resolved.released).toEqual([undefined])
    expect(prepared.released).toEqual([])
    land(prepared)
    expect(await taking).toBe(prepared)
    expect(prepared.released).toEqual(["failed"])
  })
})
