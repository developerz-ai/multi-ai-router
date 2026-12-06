/**
 * `cost-tier`: spend what is already paid for first. Subscriptions until their window is spent, then
 * pay-per-token, and free accounts last — and only in a pool that opted into a free tail
 * (developerz.ai plan 101, 25-auto-model-routing G1 + G2).
 */

import { describe, expect, test } from "bun:test"
import { selectFree } from "../../../src/services/dataplane/free-select"
import type { PolicyInput, SelectionRequest, SelectionResult } from "../../../src/services/routing"
import { runPolicy, selectAccounts } from "../../../src/services/routing"
import { account, candidate, continuous, ids, NOW, pool, snapshot, subscription } from "./fixtures"

const input = (overrides: Partial<PolicyInput> = {}): PolicyInput => ({
  now: NOW,
  candidates: [],
  sessionKey: "session-alpha",
  rotationCounter: 0,
  options: {},
  ...overrides,
})

const ask = (overrides: Partial<SelectionRequest> = {}): SelectionRequest => ({
  sessionKey: "session-alpha",
  model: "sonnet",
  keyScope: { kind: "pools", poolIds: ["team"] },
  ...overrides,
})

const expectSuccess = (result: SelectionResult) => {
  if (!result.ok) throw new Error(`expected selection to succeed: ${result.error.message}`)
  return result
}

const sub = (id: string) => subscription(id, { billing: "subscription" })
const metered = (id: string) => account(id, { billing: "metered" })
const free = (id: string) => account(id, { billing: "free" })

describe("cost-tier ordering", () => {
  test("subscription, then metered, then free — whatever the declared order", () => {
    const ordered = runPolicy(
      "cost-tier",
      input({
        candidates: [candidate(free("f"), 0), candidate(metered("m"), 1), candidate(sub("s"), 2)],
      }),
    ).ordered
    expect(ids(ordered)).toEqual(["s", "m", "f"])
  })

  test("an account with no billing stated ranks as metered, the column's default", () => {
    const ordered = runPolicy(
      "cost-tier",
      input({ candidates: [candidate(account("plain"), 0), candidate(sub("s"), 1)] }),
    ).ordered
    expect(ids(ordered)).toEqual(["s", "plain"])
  })

  test("within one tier, sessions spread across the accounts instead of piling onto one", () => {
    const subs = [sub("a"), sub("b"), sub("c"), sub("d")].map((entry, order) =>
      candidate(entry, order),
    )
    const heads = new Set<string>()
    for (let index = 0; index < 200; index += 1) {
      const head = runPolicy("cost-tier", input({ candidates: subs, sessionKey: `s-${index}` }))
        .ordered[0]
      heads.add(head?.account.id ?? "")
    }
    expect(heads.size).toBe(4)
  })

  test("a session keeps its account within a tier — the prompt cache stays warm", () => {
    const subs = [sub("a"), sub("b"), sub("c")].map((entry, order) => candidate(entry, order))
    const forward = runPolicy("cost-tier", input({ candidates: subs })).ordered
    const reversed = runPolicy("cost-tier", input({ candidates: [...subs].reverse() })).ordered
    expect(forward[0]?.account.id).toBe(reversed[0]?.account.id ?? "")
  })
})

describe("cost-tier selection", () => {
  test("a subscription whose window is spent hands the request to metered", () => {
    const state = snapshot(
      [subscription("s", { billing: "subscription", quotaWindows: [continuous(1)] }), metered("m")],
      [pool("team", ["s", "m"], { policy: "cost-tier" })],
    )
    expect(ids(expectSuccess(selectAccounts(state, ask())).candidates)).toEqual(["m"])
  })

  test("without a free tail, a free account never serves a named model", () => {
    const state = snapshot(
      [free("f"), metered("m")],
      [pool("team", ["f", "m"], { policy: "cost-tier" })],
    )
    expect(ids(expectSuccess(selectAccounts(state, ask())).candidates)).toEqual(["m"])
  })

  test("a pool holding only free accounts and no free tail answers a named model with 404", () => {
    const state = snapshot([free("f")], [pool("team", ["f"], { policy: "cost-tier" })])
    const result = selectAccounts(state, ask())
    if (result.ok) throw new Error("expected selection to fail")
    expect(result.error.status).toBe(404)
    expect(result.error.message).toContain("free tail")
  })

  test("with a free tail, free accounts are the last resort for a named model", () => {
    const state = snapshot(
      [free("f"), metered("m"), sub("s")],
      [pool("team", ["f", "m", "s"], { policy: "cost-tier", freeTail: true })],
    )
    expect(ids(expectSuccess(selectAccounts(state, ask())).candidates)).toEqual(["s", "m", "f"])
  })

  test("the free tail is off unless the pool turns it on", () => {
    expect(pool("team", []).freeTail).toBeUndefined()
  })

  test("a client that asks for `free` still reaches a free account in a pool without a free tail", () => {
    const id = "free-model:free"
    const state = snapshot(
      [account("f", { billing: "free", provider: "kilo", supportedModels: [id] })],
      [pool("team", ["f"], { policy: "cost-tier" })],
    )
    const result = selectFree(state, ask({ model: "free" }), undefined, [
      { name: "free-model", intelligenceIndex: null, ids: { kilo: [id] } },
    ])
    expect(ids(expectSuccess(result).candidates)).toEqual(["f"])
  })

  test("other policies are unchanged: a free account in a sticky pool still serves by name", () => {
    const state = snapshot([free("f")], [pool("team", ["f"])])
    expect(ids(expectSuccess(selectAccounts(state, ask())).candidates)).toEqual(["f"])
  })
})
