import { describe, expect, test } from "bun:test"
import { awaitsModelHold } from "../../../src/services/dataplane/model-hold-wait"
import {
  type HungModel,
  type HungModelOptions,
  hungHold,
  isHung,
  selectAccounts,
  strikeHung,
} from "../../../src/services/routing"
import { account, at, NOW, pool, snapshot } from "./fixtures"

const OPTIONS: HungModelOptions = {
  afterMs: 60_000,
  threshold: 3,
  holdMs: 120_000,
  maxHoldMs: 900_000,
}
const MINUTE = 60_000

describe("what counts as a hang", () => {
  test("a client or a gateway that gave up early says nothing about the model", () => {
    expect(isHung({ waitedMs: 0 }, OPTIONS)).toBe(false)
    expect(isHung({ waitedMs: 59_999 }, OPTIONS)).toBe(false)
    expect(isHung({ waitedMs: 60_000 }, OPTIONS)).toBe(true)
  })

  test("the router's own deadline always does: it was as long as the operator would wait", () => {
    expect(isHung("deadline", OPTIONS)).toBe(true)
  })
})

describe("the hold", () => {
  /** An attempt sent at one minute and given up on at another. */
  const attempt = (started: number, ended: number) => ({
    startedAt: at(started * MINUTE),
    endedAt: at(ended * MINUTE),
  })
  const held = (from: number, until: number, strikes = 3): HungModel => ({
    strikes,
    hold: { from: at(from * MINUTE), until: at(until * MINUTE) },
  })

  test("strikes under the threshold hold nothing", () => {
    const one = strikeHung(undefined, attempt(0, 2), OPTIONS)
    const two = strikeHung(one, attempt(1, 3), OPTIONS)
    expect([one, two]).toEqual([{ strikes: 1 }, { strikes: 2 }])
    expect(hungHold(two, at(3 * MINUTE))).toBeNull()
    expect(strikeHung(two, attempt(2, 4), OPTIONS)).toEqual(held(4, 6))
  })

  test("doubles per hung probe and stops at the ceiling", () => {
    let hung = held(0, 2)
    const minutes: number[] = []
    for (let i = 0; i < 5; i += 1) {
      const sent = hung.hold?.until ?? NOW
      const ended = new Date(sent.getTime() + 5 * MINUTE)
      hung = strikeHung(hung, { startedAt: sent, endedAt: ended }, OPTIONS)
      minutes.push(((hung.hold?.until.getTime() ?? 0) - ended.getTime()) / MINUTE)
    }
    expect(minutes).toEqual([4, 8, 15, 15, 15])
  })

  test("an attempt sent before it formed is the same incident, inside the hold and after it", () => {
    const hold = held(5, 7)
    expect(strikeHung(hold, attempt(4, 6), OPTIONS)).toBe(hold)
    expect(strikeHung(hold, attempt(4, 9), OPTIONS)).toBe(hold)
    // One that ends while a probe is out neither doubles the hold nor takes the probe's turn.
    const probing = { ...hold, probe: { token: 1, until: at(17 * MINUTE) } }
    expect(strikeHung(probing, attempt(4, 8), OPTIONS)).toBe(probing)
    // The probe itself, sent after it, is news.
    expect(strikeHung(probing, attempt(7, 12), OPTIONS)).toEqual(held(12, 16, 4))
  })

  test("names its end, and while a probe is out names none", () => {
    const hold = { from: at(-1), until: at(1) }
    expect(hungHold(undefined, NOW)).toBeNull()
    expect(hungHold({ strikes: 3, hold }, NOW)).toEqual({ resetsAt: at(1) })
    expect(hungHold({ strikes: 3, hold }, at(1))).toBeNull()
    const probe = { token: 1, until: at(9) }
    expect(hungHold({ strikes: 3, hold, probe }, at(1))).toEqual({})
    // The claim's own end is the exit for a probe that never reports.
    expect(hungHold({ strikes: 3, hold, probe }, at(9))).toBeNull()
  })
})

describe("selection over a snapshot with a held pair", () => {
  const nim = (hung: HungModel) =>
    account("nim", {
      modelAliases: { free: "vendor/hung" },
      hungModels: new Map([["vendor/hung", hung]]),
    })
  const held = nim({ strikes: 3, hold: { from: NOW, until: at(2 * MINUTE) } })
  const backup = account("backup", { modelAliases: { free: "vendor/fine" } })
  const chain = pool("app", ["nim", "backup"], { policy: "priority-failover" })
  const pick = (model: string, accounts = [held, backup], now = NOW) =>
    selectAccounts(snapshot(accounts, [chain], now), {
      model,
      sessionKey: "s",
      keyScope: { kind: "pools", poolIds: ["app"] },
    })
  const ids = (result: ReturnType<typeof pick>) =>
    result.ok ? result.candidates.map((candidate) => candidate.account.id) : []

  test("is left out for that model under any name it is asked by, and for no other", () => {
    expect(ids(pick("free"))).toEqual(["backup"])
    expect(ids(pick("vendor/hung"))).toEqual(["backup"])
    expect(ids(pick("vendor/other"))).toContain("nim")
  })

  test("comes back when the hold ends", () => {
    expect(ids(pick("free", [held, backup], at(2 * MINUTE)))).toEqual(["nim", "backup"])
  })

  test("alone, is a 429 with the hold's end, in words that blame no quota", () => {
    const refused = pick("free", [held])
    if (refused.ok) throw new Error("a held pair was offered")
    expect(refused.error.status).toBe(429)
    expect(refused.error.message).toContain(
      "1 of 1 account in pool app is not answering requests for this model (nim), earliest reset 2026-01-01T12:02:00.000Z (estimated)",
    )
    expect(refused.decision.rejected[0]).toMatchObject({ modelHold: true, hung: true })
  })

  test("an account that is itself out says so, with its own longer wait", () => {
    const cooling = {
      ...held,
      status: "cooling_down" as const,
      health: {
        ...held.health,
        cooldownUntil: at(60 * MINUTE),
        cooldownSource: "provider-reported" as const,
      },
    }
    const refused = pick("free", [cooling])
    if (refused.ok) throw new Error("a cooling account was offered")
    expect(refused.decision.rejected[0]).toMatchObject({ resetsAt: at(60 * MINUTE) })
    expect(refused.decision.rejected[0]?.hung).toBeUndefined()
  })

  test("throttled on the same model too, the hold that ends last is the one reported", () => {
    const both = (throttledFor: number, hung: HungModel) => {
      const refusedModels = new Map([
        ["vendor/hung", { reason: "rate-limited" as const, until: at(throttledFor) }],
      ])
      const refused = pick("free", [{ ...nim(hung), refusedModels }])
      if (refused.ok) throw new Error("a held pair was offered")
      return {
        entry: refused.decision.rejected[0],
        waited: awaitsModelHold(refused.decision, at(30_000)),
      }
    }
    const hold = { from: NOW, until: at(2 * MINUTE) }

    const short = both(10_000, { strikes: 3, hold })
    expect(short.entry).toMatchObject({ hung: true, resetsAt: at(2 * MINUTE) })
    expect(short.waited).toBe(false)

    const long = both(5 * MINUTE, { strikes: 3, hold })
    expect(long.entry).toMatchObject({ modelHold: true, resetsAt: at(5 * MINUTE) })
    expect(long.entry?.hung).toBeUndefined()

    // Nobody knows when a probe ends, so the throttle's own end promises nothing.
    const probe = { token: 1, until: at(10 * MINUTE) }
    const probing = both(10_000, { strikes: 3, hold: { from: NOW, until: NOW }, probe })
    expect(probing.entry).toMatchObject({ hung: true })
    expect(probing.entry?.resetsAt).toBeUndefined()
    expect(probing.waited).toBe(false)

    // A hold that is over, or strikes under the threshold, leave the throttle as it was.
    expect(both(10_000, { strikes: 2 })).toMatchObject({
      entry: { resetsAt: at(10_000) },
      waited: true,
    })
  })

  test("beside a rate-limited account, each condition is named", () => {
    const limited = account("backup", {
      modelAliases: { free: "vendor/fine" },
      status: "cooling_down",
      health: { ...backup.health, cooldownUntil: at(MINUTE), cooldownSource: "provider-reported" },
    })
    const refused = pick("free", [held, limited])
    if (refused.ok) throw new Error("a held pair was offered")
    expect(refused.error.message).toContain(
      "are rate limited or out of quota, or not answering requests for this model",
    )
  })
})
