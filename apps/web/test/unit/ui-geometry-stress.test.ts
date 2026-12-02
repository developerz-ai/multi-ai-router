import { describe, expect, test } from "bun:test"
import { type CardMeas, Checker, type PageMeas } from "../../ui-geometry/geometry"
import { assertStress } from "../../ui-geometry/stress"

const BOX = { x: 0, y: 0, width: 10, height: 10 }
const card = (text: string | null, stored = false): CardMeas => ({
  box: BOX,
  name: BOX,
  costBlock: BOX,
  costText: BOX,
  costBlockText: text,
  badges: stored ? [{ text: "stored", box: BOX, background: "rgb(0, 0, 0)", opacity: "1" }] : [],
})
const page = (cards: CardMeas[]): PageMeas => ({
  cards,
  scrollWidth: 10,
  viewportWidth: 10,
  viewportHeight: 10,
})
const keys = { cards: 2, figures: [{ label: "big", text: "$45,679" }], storedCardNotZero: false }

describe("assertStress", () => {
  test("a stress figure reading $0.00 (id renamed on one side) fails by name", () => {
    const c = new Checker()
    assertStress(c, "keys", page([card("metered$0.00"), card("metered$34.56")]), keys)
    expect(c.failures.join("\n")).toContain('stress cell "big"')
  })

  test("a card count short of the fixture fails", () => {
    const c = new Checker()
    assertStress(c, "keys", page([card("metered$45,679")]), keys)
    expect(c.failures.join("\n")).toContain("rendered 1 cards, fixture defines 2")
  })

  test("a STORED card with a $0.00 figure fails; two real figures pass", () => {
    const want = { cards: 1, figures: [], storedCardNotZero: true }
    const bad = new Checker()
    assertStress(bad, "accounts", page([card("1 req$0.00 · $9.00 notional", true)]), want)
    expect(bad.failures.length).toBe(1)
    const good = new Checker()
    assertStress(good, "accounts", page([card("1 req$8.00 · $9.00 notional", true)]), want)
    expect(good.failures).toEqual([])
  })
})
