import { describe, expect, test } from "bun:test"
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
  test("strikes under the threshold hold nothing", () => {
    const one = strikeHung(undefined, NOW, OPTIONS)
    const two = strikeHung(one, at(MINUTE), OPTIONS)
    expect([one, two]).toEqual([{ strikes: 1 }, { strikes: 2 }])
    expect(hungHold(two, at(MINUTE))).toBeNull()
  })

  test("doubles per hung probe and stops at the ceiling", () => {
    let hung: HungModel | undefined
    let now = NOW
    const minutes: number[] = []
    for (let i = 0; i < 8; i += 1) {
      hung = strikeHung(hung, now, OPTIONS)
      if (hung.until === undefined) continue
      minutes.push((hung.until.getTime() - now.getTime()) / MINUTE)
      now = hung.until
    }
    expect(minutes).toEqual([2, 4, 8, 15, 15, 15])
  })

  test("attempts already in flight when it formed are the same incident", () => {
    const held: HungModel = { strikes: 3, until: at(2 * MINUTE) }
    expect(strikeHung(held, at(MINUTE), OPTIONS)).toBe(held)
    // Its end is exclusive: at that instant the pair may be asked, and a hang is news.
    expect(strikeHung(held, at(2 * MINUTE), OPTIONS).strikes).toBe(4)
  })

  test("a probe that hung is news, though the pair was refusing everyone else meanwhile", () => {
    const probing: HungModel = {
      strikes: 3,
      until: at(0),
      probe: { token: 1, until: at(15 * MINUTE) },
    }
    expect(strikeHung(probing, at(5 * MINUTE), OPTIONS)).toEqual({
      strikes: 4,
      until: at(9 * MINUTE),
    })
  })

  test("names its end, and while a probe is out names none", () => {
    expect(hungHold(undefined, NOW)).toBeNull()
    expect(hungHold({ strikes: 3, until: at(1) }, NOW)).toEqual({ resetsAt: at(1) })
    expect(hungHold({ strikes: 3, until: at(0) }, NOW)).toBeNull()
    const probe = { token: 1, until: at(1) }
    expect(hungHold({ strikes: 3, until: at(0), probe }, NOW)).toEqual({})
    // The claim's own end is the exit for a probe that never reports.
    expect(hungHold({ strikes: 3, until: at(0), probe }, at(1))).toBeNull()
  })
})

describe("selection over a snapshot with a held pair", () => {
  const nim = (hung: HungModel) =>
    account("nim", {
      modelAliases: { free: "vendor/hung" },
      hungModels: new Map([["vendor/hung", hung]]),
    })
  const held = nim({ strikes: 3, until: at(2 * MINUTE) })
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
