import { describe, expect, test } from "bun:test"
import {
  type BadgeMeas,
  type Box,
  backgroundAlpha,
  type CardMeas,
  Checker,
  contained,
  intersects,
  type PageMeas,
} from "../../ui-geometry/geometry"
import {
  assertAccountDetail,
  assertAccounts,
  assertColumns,
  assertKeys,
  assertOneColumn,
} from "../../ui-geometry/rules"

// The geometry gate's rules, tested the way the repo tests everything: failure
// case first, each one the prod fingerprint it exists to catch — the #62
// overlap (now cost ink through a card's header pill), the translucent pill,
// the escaped block, and the empty selector scope that is how #94 got through
// CI green.

const CARD: Box = { x: 100, y: 50, width: 340, height: 300 }
const NAME: Box = { x: 110, y: 60, width: 200, height: 20 }
const COST: Box = { x: 110, y: 200, width: 150, height: 30 }
const BADGE_BOX: Box = { x: 360, y: 60, width: 60, height: 18 }

const badge = (background: string, over: Partial<BadgeMeas> = {}): BadgeMeas => ({
  text: "stored",
  box: BADGE_BOX,
  background,
  opacity: "1",
  ...over,
})

const card = (over: Partial<CardMeas> = {}): CardMeas => ({
  box: CARD,
  name: NAME,
  costBlock: COST,
  costText: COST,
  costBlockText: "$1.00 · $2.00 notional",
  badges: [badge("rgb(18, 22, 31)")],
  ...over,
})

const page = (cards: CardMeas[], over: Partial<PageMeas> = {}): PageMeas => ({
  cards,
  scrollWidth: 1024,
  viewportWidth: 1024,
  viewportHeight: 900,
  ...over,
})

const failsWith = (meas: PageMeas, fragment: string, assert = assertAccounts) => {
  const c = new Checker()
  assert(c, meas)
  return c.failures.some((f) => f.includes(fragment))
}

describe("assertAccounts", () => {
  test("cost ink pushed through the plan badge fails (#62)", () => {
    const through: Box = { x: 340, y: 62, width: 60, height: 14 }
    expect(failsWith(page([card({ costText: through })]), "cost text intersects badge")).toBe(true)
  })

  test("a request count reaching the pill fails even when the spend span clears it", () => {
    const blockThrough: Box = { x: 110, y: 62, width: 300, height: 30 }
    const meas = page([card({ costBlock: blockThrough, costText: COST })])
    expect(failsWith(meas, "cost block intersects badge")).toBe(true)
  })

  test("a cost block escaping its card fails", () => {
    const escaped: Box = { x: 110, y: 200, width: 400, height: 30 }
    expect(
      failsWith(page([card({ costBlock: escaped, costText: COST })]), "cost block ink escapes"),
    ).toBe(true)
  })

  test("a long name painting over the plan badge fails", () => {
    const longName: Box = { x: 110, y: 60, width: 300, height: 20 }
    expect(failsWith(page([card({ name: longName })]), "name intersects badge")).toBe(true)
  })

  test("a name clipped past the card edge fails", () => {
    const clipped: Box = { x: 110, y: 60, width: 500, height: 20 }
    expect(failsWith(page([card({ name: clipped, badges: [] })]), "name ink escapes")).toBe(true)
  })

  test("a translucent badge fails the alpha rule", () => {
    const meas = page([card({ badges: [badge("rgba(18, 22, 31, 0.14)")] })])
    expect(failsWith(meas, "alpha 0.14")).toBe(true)
  })

  test("a page whose cost selector matched nothing fails by name (#94's gap)", () => {
    expect(failsWith(page([card({ costBlock: null, costText: null })]), "zero cost blocks")).toBe(
      true,
    )
  })

  test("cost blocks matched but no cost-text span fails by name", () => {
    expect(failsWith(page([card({ costText: null })]), "matched zero cost-text spans")).toBe(true)
  })

  test("a card silently dropping its cost block fails the card count", () => {
    const meas = page([card(), card({ costBlock: null, costText: null })])
    expect(failsWith(meas, "only 1 of 2 cards have a cost block")).toBe(true)
  })

  test("no header badge anywhere fails on the empty scope", () => {
    expect(failsWith(page([card({ badges: [] })]), "zero header badges")).toBe(true)
  })

  test("a page with no stored credential badge fails by name", () => {
    const meas = page([card({ badges: [badge("rgb(18, 22, 31)", { text: "Max 20×" })] })])
    expect(failsWith(meas, 'no credential badge reading "stored"')).toBe(true)
  })

  test("a horizontal page scroll fails", () => {
    expect(
      failsWith(page([card()], { scrollWidth: 420, viewportWidth: 390 }), "scrolls sideways"),
    ).toBe(true)
  })

  test("a clean measurement passes", () => {
    const c = new Checker()
    assertAccounts(c, page([card()]))
    expect(c.failures).toEqual([])
  })
})

describe("assertKeys", () => {
  const keyCard = (over: Partial<CardMeas> = {}) =>
    card({ costText: null, badges: [badge("rgb(18, 22, 31)", { text: "active" })], ...over })

  test("a missing figure fails even when its cost block exists", () => {
    expect(failsWith(page([keyCard()]), "cost-text", assertKeys)).toBe(true)
  })

  test("a five-digit spend list spilling past its card fails", () => {
    const spilled: Box = { x: 110, y: 200, width: 400, height: 30 }
    expect(
      failsWith(page([keyCard({ costBlock: spilled })]), "cost block ink escapes", assertKeys),
    ).toBe(true)
  })

  test("spend ink reaching the state pill fails", () => {
    const through: Box = { x: 340, y: 62, width: 60, height: 14 }
    expect(
      failsWith(page([keyCard({ costBlock: through })]), "cost block intersects badge", assertKeys),
    ).toBe(true)
  })

  test("keys need no stored badge but do measure the spend figure", () => {
    const c = new Checker()
    assertKeys(c, page([keyCard({ costText: COST })]))
    expect(c.failures).toEqual([])
  })

  test("a five-digit spend dd escaping its card fails even when the block fits", () => {
    const figure: Box = { x: 110, y: 200, width: 400, height: 30 }
    expect(
      failsWith(page([keyCard({ costText: figure })]), "spend figure escapes its card", assertKeys),
    ).toBe(true)
  })

  test("a spend dd reaching the state pill fails", () => {
    const through: Box = { x: 340, y: 62, width: 60, height: 14 }
    expect(
      failsWith(
        page([keyCard({ costText: through })]),
        "spend figure intersects badge",
        assertKeys,
      ),
    ).toBe(true)
  })

  test("keys keep the zero-match selector guard on the whole cost block", () => {
    expect(
      failsWith(
        page([keyCard({ costBlock: null, costText: null })]),
        "zero cost blocks",
        assertKeys,
      ),
    ).toBe(true)
  })
})

describe("assertAccountDetail", () => {
  const sheet: Box = { x: 0, y: 0, width: 390, height: 900 }
  const close: Box = { x: 320, y: 16, width: 56, height: 36 }
  const spend: Box = { x: 20, y: 400, width: 120, height: 18 }
  const badge: Box = { x: 20, y: 60, width: 80, height: 24 }

  test("a full-screen sheet with a close control holds at 390px", () => {
    const c = new Checker()
    assertAccountDetail(
      c,
      page([card()], {
        detail: { sheet, close, spend, notional: spend, badge },
        viewportWidth: 390,
      }),
      390,
    )
    expect(c.failures).toEqual([])
  })

  test("a sheet that never opened fails by name", () => {
    const c = new Checker()
    assertAccountDetail(c, page([card()]), 1280)
    expect(c.failures.join("\n")).toContain("no detail sheet was open")
  })

  test("a phone sheet that is not full-screen fails", () => {
    const c = new Checker()
    assertAccountDetail(
      c,
      page([card()], {
        detail: { sheet: { ...sheet, width: 350 }, close, spend, notional: spend, badge },
      }),
      390,
    )
    expect(c.failures.join("\n")).toContain("full-screen sheet")
  })

  test("a missing close control fails", () => {
    const c = new Checker()
    assertAccountDetail(
      c,
      page([card()], { detail: { sheet, close: null, spend, notional: spend, badge } }),
      390,
    )
    expect(c.failures.join("\n")).toContain("close control is not painted")
  })

  test("spend through the plan badge fails", () => {
    const c = new Checker()
    assertAccountDetail(
      c,
      page([card()], {
        detail: { sheet, close, spend: { ...spend, y: 62 }, notional: spend, badge },
      }),
      390,
    )
    expect(c.failures.join("\n")).toContain("spend paints over the plan badge")
  })
  test("short sheets, missing figures and escaped notional fail", () => {
    for (const detail of [
      { sheet: { ...sheet, height: 500 }, close, spend, notional: spend, badge },
      { sheet, close, spend, notional: null, badge },
      { sheet, close, spend, notional: { ...spend, x: 400 }, badge },
      { sheet, close, spend, notional: spend, badge: null },
      { sheet, close: { ...close, y: 950 }, spend, notional: spend, badge },
    ]) {
      const c = new Checker()
      assertAccountDetail(c, page([card()], { detail, viewportWidth: 390 }), 390)
      expect(c.failures.length).toBeGreaterThan(0)
    }
  })
})

describe("assertOneColumn", () => {
  test("stacked cards with different left edges are still one column", () => {
    const c = new Checker()
    const meas = page([
      card({ box: { x: 16, y: 60, width: 358, height: 300 } }),
      card({ box: { x: 24, y: 400, width: 342, height: 300 } }),
    ])
    assertOneColumn(c, meas, "accounts @390")
    expect(c.failures).toEqual([])
  })

  test("side-by-side cards overlapping vertically are two columns", () => {
    const c = new Checker()
    const meas = page([
      card({ box: { x: 16, y: 60, width: 170, height: 300 } }),
      card({ box: { x: 200, y: 120, width: 170, height: 300 } }),
    ])
    assertOneColumn(c, meas, "accounts @390")
    expect(c.failures.join("\n")).toContain("side by side")
  })

  test("same-row cards whose boxes overlap horizontally are still not one column", () => {
    const c = new Checker()
    const meas = page([
      card({ box: { x: 16, y: 60, width: 204, height: 300 } }),
      card({ box: { x: 180, y: 60, width: 194, height: 300 } }),
    ])
    assertOneColumn(c, meas, "accounts @390")
    expect(c.failures.join("\n")).toContain("side by side")
  })

  test("two card columns at phone width fail; one passes", () => {
    const bad = new Checker()
    assertOneColumn(bad, page([card(), card({ box: { ...CARD, x: 460 } })]), "accounts @390")
    expect(bad.failures.join("\n")).toContain("side by side")
    const good = new Checker()
    assertOneColumn(good, page([card(), card({ box: { ...CARD, y: 400 } })]), "accounts @390")
    expect(good.failures).toEqual([])
  })
})

describe("geometry primitives", () => {
  test("containment and intersection agree at the epsilon boundary", () => {
    const touching: Box = { x: 439.7, y: 55, width: 40, height: 18 }
    expect(contained(touching, CARD)).toBe(false)
    expect(intersects(COST, BADGE_BOX)).toBe(false)
  })

  test("alpha parsing defaults opaque rgb() to 1 and rejects garbage", () => {
    expect(backgroundAlpha("rgb(18, 22, 31)")).toBe(1)
    expect(backgroundAlpha("rgba(18, 22, 31, 0)")).toBe(0)
    expect(Number.isNaN(backgroundAlpha("var(--surface-raised)"))).toBe(true)
  })
})

describe("assertColumns", () => {
  const at = (x: number, y: number) => card({ box: { x, y, width: 300, height: 300 } })

  test("two cards in a row where three were expected fails, naming both counts", () => {
    const c = new Checker()
    assertColumns(c, page([at(0, 0), at(320, 0), at(0, 320)]), "accounts @1280", 3)
    expect(c.failures.some((f) => f.includes("2 cards in its widest row, expected 3"))).toBe(true)
  })

  test("three cards stacked at the same x and y are not three columns", () => {
    const c = new Checker()
    assertColumns(c, page([at(0, 0), at(0, 0), at(0, 0)]), "accounts @1280", 3)
    expect(c.failures.some((f) => f.includes("overlap horizontally"))).toBe(true)
  })

  test("a staircase is not a row: no three cards share one vertical span", () => {
    const c = new Checker()
    assertColumns(c, page([at(0, 0), at(320, 200), at(640, 400)]), "accounts @1280", 3)
    expect(c.failures.some((f) => f.includes("2 cards in its widest row, expected 3"))).toBe(true)
  })

  test("two cards in one column that share no vertical space are not flagged as overlapping", () => {
    // The middle card's row reaches both: the outer two share its y-range, not each other's.
    const c = new Checker()
    assertColumns(c, page([at(0, 0), at(320, 200), at(0, 400)]), "accounts @1024", 2)
    expect(c.failures).toEqual([])
  })

  test("a fourth column where three were expected fails", () => {
    const c = new Checker()
    const row = [at(0, 0), at(320, 0), at(640, 0), at(960, 0)]
    assertColumns(c, page(row), "accounts @1280", 3)
    expect(c.failures.some((f) => f.includes("4 cards in its widest row, expected 3"))).toBe(true)
  })

  test("a full row of three passes, whatever the rows below hold", () => {
    const c = new Checker()
    assertColumns(c, page([at(0, 0), at(320, 0), at(640, 0), at(0, 320)]), "accounts @1280", 3)
    expect(c.failures).toEqual([])
  })
})
