import { describe, expect, test } from "bun:test"
import {
  NO_PROBES,
  type ProbeHistory,
  probeAnswered,
  probeFailed,
  probeModel,
} from "../../../src/services/dataplane/recovery-probe-model"
import type { BillingRule } from "../../../src/services/routing"
import { account } from "../routing/fixtures"

const DEFAULTS = { zai: "glm-default" }
const declares = (...supportedModels: string[]) =>
  account("a", { provider: "zai", supportedModels })
const failed = (...models: string[]) =>
  models.reduce<ProbeHistory>(
    (history, model) => probeFailed(history, { model, refused: false }),
    NO_PROBES,
  )
const refused = (history: ProbeHistory, model: string) =>
  probeFailed(history, { model, refused: true })

describe("the model a router-sent probe asks", () => {
  test("nothing known: the operator's first declared model", () => {
    expect(probeModel(declares("one", "two"), DEFAULTS)).toEqual({
      model: "one",
      source: "declared",
      others: "untried",
    })
  })

  test("the provider's default only when the account declares none", () => {
    expect(probeModel(account("a", { provider: "zai" }), DEFAULTS)).toEqual({
      model: "glm-default",
      source: "provider-default",
      others: "refused",
    })
    expect(probeModel(account("a", { provider: "zai" }), {})).toBeUndefined()
  })

  test("the model that last answered goes first", () => {
    const history = probeAnswered(NO_PROBES, "two")
    expect(probeModel(declares("one", "two"), DEFAULTS, history)).toEqual({
      model: "two",
      source: "last-answered",
      others: "untried",
    })
  })

  test("a model that answered once and is declared no longer is not asked", () => {
    const history = probeAnswered(NO_PROBES, "gone")
    expect(probeModel(declares("one"), DEFAULTS, history)?.model).toBe("one")
  })

  test("a failed model is not asked again while another is untried", () => {
    const account = declares("one", "two", "three")
    expect(probeModel(account, DEFAULTS, failed("one"))).toMatchObject({
      model: "two",
      others: "untried",
    })
    expect(probeModel(account, DEFAULTS, failed("one", "two"))).toMatchObject({
      model: "three",
      others: "failed",
    })
  })

  test("three models failing in a row is the account's evidence, however many are left to ask", () => {
    const many = declares("one", "two", "three", "four", "five")
    // The third one asked: its failure is the first strike, and the next one asks a new model still.
    expect(probeModel(many, DEFAULTS, failed("one", "two"))).toMatchObject({
      model: "three",
      others: "failed",
    })
    expect(probeModel(many, DEFAULTS, failed("one", "two", "three"))).toMatchObject({
      model: "four",
      others: "failed",
    })
    // A refused ping is no evidence, so it does not count towards the three.
    const history = refused(refused(failed("one"), "two"), "three")
    expect(probeModel(many, DEFAULTS, history)).toMatchObject({ model: "four", others: "untried" })
  })

  test("the last answered model that now hangs gives way like any other", () => {
    const history = probeFailed(probeAnswered(NO_PROBES, "two"), { model: "two", refused: false })
    expect(probeModel(declares("one", "two"), DEFAULTS, history)?.model).toBe("one")
  })

  test("once every model has failed they take turns, and any failure is the account's", () => {
    const account = declares("one", "two")
    let history = failed("one", "two")
    const asked: string[] = []
    for (let i = 0; i < 4; i++) {
      const choice = probeModel(account, DEFAULTS, history)
      expect(choice?.others).toBe("failed")
      asked.push(choice?.model ?? "")
      history = probeFailed(history, { model: choice?.model ?? "", refused: false })
    }
    expect(asked).toEqual(["one", "two", "one", "two"])
  })

  test("a model that refused the ping itself waits for the ones that hang to be asked again", () => {
    const history = refused(failed("slow"), "retired")
    expect(probeModel(declares("retired", "slow"), DEFAULTS, history)).toMatchObject({
      model: "slow",
      others: "refused",
    })
  })

  test("a model that refused its ping is still asked once per round of the ones that hang", () => {
    // `flaky` refused one ping and serves again; `hangs` never answers. Asking only `hangs` kept the
    // account out for good.
    let history = refused(failed("hangs", "slow"), "flaky")
    const asked: string[] = []
    for (let i = 0; i < 6; i++) {
      const model = probeModel(declares("hangs", "slow", "flaky"), DEFAULTS, history)?.model ?? ""
      asked.push(model)
      history = probeFailed(history, { model, refused: model === "flaky" })
    }
    expect(asked).toEqual(["hangs", "slow", "flaky", "hangs", "slow", "flaky"])
  })

  test("models that refused their ping take their turns too", () => {
    let history = refused(refused(failed("hangs"), "one"), "two")
    const asked: string[] = []
    for (let i = 0; i < 4; i++) {
      const model = probeModel(declares("hangs", "one", "two"), DEFAULTS, history)?.model ?? ""
      asked.push(model)
      history = probeFailed(history, { model, refused: model !== "hangs" })
    }
    expect(asked).toEqual(["hangs", "one", "hangs", "two"])
  })

  test("every other model refused its ping: asking again would only be refused again", () => {
    const history = refused(NO_PROBES, "one")
    expect(probeModel(declares("one", "two"), DEFAULTS, history)?.others).toBe("refused")
  })

  test("an answer clears the failures before it", () => {
    expect(probeAnswered(failed("one", "two"), "three")).toEqual({ answered: "three", failed: [] })
  })

  test("a model the account may not be billed for is not asked about", () => {
    const rule: BillingRule = (_account, model) => (model === "dear" ? "over the price" : null)
    expect(probeModel(declares("dear", "cheap"), DEFAULTS, NO_PROBES, rule)?.model).toBe("cheap")
    expect(probeModel(declares("dear"), DEFAULTS, NO_PROBES, rule)).toBeUndefined()
  })
})
