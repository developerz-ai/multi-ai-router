// The layout rules themselves — one function per surface, each handed a
// measurement and a Checker, each naming the issue it guards (#62/#94 for cost
// ink painting through a pill, the alpha rule for the pill's opaque background).
// Pure: no DOM, no Playwright, so a failing rule is unit-testable against a
// hand-built measurement.
//
// Both surfaces are card grids now (#557 accounts, #559 keys). The #62 shape
// survives the move intact: a cost block that must stay inside its own card and
// clear of the pill in the card's header.
import {
  type BadgeMeas,
  type Box,
  backgroundAlpha,
  type CardMeas,
  type Checker,
  clearance,
  contained,
  EPS,
  gap,
  intersects,
  type PageMeas,
} from "./geometry"

export interface PageReport {
  readonly cards: number
  readonly costBlocks: number
  readonly badges: number
  /** Smallest distance a cost block stays inside its own card, all sides, all cards. */
  readonly minCardClearance: number
  /** Smallest gap between cost ink (or the card name) and a header badge. */
  readonly minGap: number
  /** Distinct badge background alphas seen — printed so a future translucent tone is
   * visible before it fails. */
  readonly alphas: readonly number[]
}

function alphaRule(c: Checker, badges: readonly BadgeMeas[], page: string): void {
  for (const badge of badges) {
    const alpha = backgroundAlpha(badge.background)
    c.check(
      alpha === 1 && badge.opacity === "1",
      `${page}: badge "${badge.text}" background ${badge.background} has alpha ${alpha} and opacity ${badge.opacity}, expected 1 and 1 (Badge.module.scss pins it opaque for #62)`,
    )
  }
}

/** Nothing paints over a header pill: the cost ink and the card's own name stay clear of it. */
function clearOfBadges(
  c: Checker,
  page: string,
  index: number,
  card: CardMeas,
  what: string,
  ink: Box | null,
): number {
  let min = Number.POSITIVE_INFINITY
  if (ink === null) return min
  for (const badge of card.badges) {
    c.check(
      !intersects(ink, badge.box),
      `${page}: card ${index + 1} ${what} intersects badge "${badge.text}" (gap ${gap(ink, badge.box).toFixed(1)}px)`,
    )
    min = Math.min(min, gap(ink, badge.box))
  }
  return min
}

/** The rules every card surface holds, whatever its cost block is called. */
function assertCards(c: Checker, meas: PageMeas, page: string, needsText: boolean): PageReport {
  const { cards } = meas
  c.check(cards.length > 0, `${page}: no cards rendered — selector scope empty`)
  c.check(
    meas.scrollWidth <= meas.viewportWidth + EPS,
    `${page}: the page scrolls sideways — ${meas.scrollWidth}px of content in a ${meas.viewportWidth}px viewport`,
  )

  const blocks = cards.filter((card) => card.costBlock !== null)
  c.check(blocks.length > 0, `${page}: matched zero cost blocks — selector scope empty`)
  // The fixture is fixed, so every card has traffic: fewer matches than cards
  // means a card silently fell back to "no traffic" or lost a selector.
  c.check(
    blocks.length === cards.length,
    `${page}: only ${blocks.length} of ${cards.length} cards have a cost block`,
  )
  if (needsText) {
    const texts = cards.filter((card) => card.costText !== null)
    c.check(texts.length > 0, `${page}: matched zero cost-text spans — selector scope empty`)
    c.check(
      texts.length === cards.length,
      `${page}: only ${texts.length} of ${cards.length} cards have a cost-text span`,
    )
  }

  const badges = cards.flatMap((card) => card.badges)
  c.check(badges.length > 0, `${page}: matched zero header badges — selector scope empty`)
  alphaRule(c, badges, page)

  let minCardClearance = Number.POSITIVE_INFINITY
  let minGap = Number.POSITIVE_INFINITY
  cards.forEach((card, i) => {
    c.check(card.name !== null, `${page}: card ${i + 1} has no name (h3) — selector scope empty`)
    if (card.name !== null) {
      c.check(
        contained(card.name, card.box),
        `${page}: card ${i + 1} name ink escapes its card by ${(-clearance(card.name, card.box)).toFixed(1)}px`,
      )
    }
    for (const badge of card.badges) {
      c.check(
        contained(badge.box, card.box),
        `${page}: card ${i + 1} badge "${badge.text}" escapes its card`,
      )
    }
    const block = card.costBlock
    if (block !== null) {
      c.check(
        contained(block, card.box),
        `${page}: card ${i + 1} cost block ink escapes its card by ${(-clearance(block, card.box)).toFixed(1)}px (box ${JSON.stringify(block)} vs card ${JSON.stringify(card.box)})`,
      )
      minCardClearance = Math.min(minCardClearance, clearance(block, card.box))
    }
    // The whole block (sparkline, request count, figures) and the spend span both: the span
    // alone would let a request count reach the pill unchecked.
    minGap = Math.min(
      minGap,
      clearOfBadges(c, page, i, card, "cost block", card.costBlock),
      clearOfBadges(c, page, i, card, "cost text", card.costText),
      clearOfBadges(c, page, i, card, "name", card.name),
    )
  })

  return {
    cards: cards.length,
    costBlocks: blocks.length,
    badges: badges.length,
    minCardClearance,
    minGap,
    alphas: [...new Set(badges.map((badge) => backgroundAlpha(badge.background)))],
  }
}

/** Accounts: spend inside its card, clear of the plan / credential badge. */
export function assertAccounts(c: Checker, meas: PageMeas): PageReport {
  const report = assertCards(c, meas, "accounts", true)
  // The fixture's STORED account is the one #62 painted through; losing it would
  // leave the gate green over a page that no longer holds the failing shape.
  c.check(
    meas.cards.some((card) => card.badges.some((b) => b.text.toLowerCase() === "stored")),
    `accounts: no credential badge reading "stored" on the page — the fixture's STORED account is gone`,
  )
  return report
}

/**
 * A direct `?account=` link opens the pane at every width. The sheet stays on-screen, its close
 * control is painted, and spend never paints over the plan badge. Below 1280px it is a full-screen
 * sheet; above it is a side pane over the mounted list.
 */
export function assertAccountDetail(c: Checker, meas: PageMeas, width: number): void {
  const d = meas.detail
  c.check(d != null, `accounts detail @${width}: no detail sheet was open`)
  if (d == null) return
  c.check(d.sheet !== null, `accounts detail @${width}: the dialog has no box`)
  c.check(
    d.close !== null && d.close.width > 0 && d.close.height > 0,
    `accounts detail @${width}: the close control is not painted`,
  )
  if (d.sheet === null) return
  const viewport = { x: 0, y: 0, width: meas.viewportWidth, height: meas.viewportHeight }
  c.check(
    d.close !== null && contained(d.close, d.sheet) && contained(d.close, viewport),
    `accounts detail @${width}: close control is outside sheet or viewport`,
  )
  const onScreen =
    d.sheet.x >= -EPS &&
    d.sheet.y >= -EPS &&
    d.sheet.x + d.sheet.width <= meas.viewportWidth + EPS &&
    d.sheet.width <= meas.viewportWidth + EPS
  c.check(onScreen, `accounts detail @${width}: the sheet extends past the viewport`)
  if (width < 1280) {
    c.check(
      Math.abs(d.sheet.width - meas.viewportWidth) <= EPS &&
        Math.abs(d.sheet.height - meas.viewportHeight) <= EPS &&
        Math.abs(d.sheet.x) <= EPS &&
        Math.abs(d.sheet.y) <= EPS,
      `accounts detail @${width}: expected a full-screen sheet, got ${d.sheet.width}px in ${meas.viewportWidth}px`,
    )
  }
  c.check(d.badge !== null, `accounts detail @${width}: plan badge missing`)
  for (const spend of [d.spend, d.notional]) {
    c.check(spend !== null, `accounts detail @${width}: spend missing`)
    if (spend === null) continue
    c.check(contained(spend, d.sheet), `accounts detail @${width}: spend paints outside the sheet`)
    if (d.badge !== null) {
      c.check(
        !intersects(spend, d.badge),
        `accounts detail @${width}: spend paints over the plan badge`,
      )
    }
  }
}

/** Keys: the spend list inside its card, clear of the state pill. */
export function assertKeys(c: Checker, meas: PageMeas): PageReport {
  // The stress figure is the notional/metered *figure* itself, not just its row:
  // a five-digit spend may fit in a grid whose other labels shrink. Measure that
  // dd span too, while keeping the whole block containment and pill-clearance
  // rules that already guard the rest of the cost block.
  const report = assertCards(c, meas, "keys", true)
  meas.cards.forEach((card, i) => {
    if (card.costText === null) return
    c.check(
      contained(card.costText, card.box),
      `keys: card ${i + 1} spend figure escapes its card by ${(-clearance(card.costText, card.box)).toFixed(1)}px`,
    )
    clearOfBadges(c, "keys", i, card, "spend figure", card.costText)
  })
  return report
}

/**
 * A phone: one column of cards. Stacked cards never share a y-range, so any two cards that
 * overlap vertically are not one column — whether their boxes sit apart or overlap
 * horizontally. Left edges are not compared: a stacked card with its own inset is fine.
 */
export function assertOneColumn(c: Checker, meas: PageMeas, page: string): void {
  const sideBySide = meas.cards.some((a, i) =>
    meas.cards
      .slice(i + 1)
      .some(
        (b) =>
          Math.min(a.box.y + a.box.height, b.box.y + b.box.height) - Math.max(a.box.y, b.box.y) >
          EPS,
      ),
  )
  c.check(!sideBySide, `${page}: cards sit side by side at phone width, expected one column`)
}

/** Overlap of two spans on one axis, in px; ≤ EPS is "apart". */
const overlap = (a0: number, a1: number, b0: number, b1: number) =>
  Math.min(a1, b1) - Math.max(a0, b0)

/**
 * The most intervals that share one common point — a sweep over the edges. Pairwise overlap is not
 * enough: a staircase of cards each overlapping its neighbour is never one row.
 */
function maxSimultaneous(spans: readonly (readonly [number, number])[]): number {
  // Ends before starts at the same coordinate, and EPS of slack: touching edges are not a row.
  const edges = spans
    .flatMap(([from, to]) => [
      { at: from + EPS, delta: 1 },
      { at: to, delta: -1 },
    ])
    .sort((a, b) => a.at - b.at || a.delta - b.delta)
  let open = 0
  let most = 0
  for (const edge of edges) {
    open += edge.delta
    most = Math.max(most, open)
  }
  return most
}

/**
 * E's account grid (#557): three columns from 1280px, two at 1024px. The widest row is counted —
 * cards whose y-ranges overlap share a row — so a short last row or a smaller group never fails it.
 * Cards in one row must also sit apart horizontally: three cards stacked at the same x and y share
 * a y-range too, and are one column, not three. Only a pair that shares vertical space counts: two
 * cards in one column can both reach a taller neighbour's y-range without touching each other.
 */
export function assertColumns(c: Checker, meas: PageMeas, page: string, expected: number): void {
  const yOverlap = (a: Box, b: Box) => overlap(a.y, a.y + a.height, b.y, b.y + b.height) > EPS
  const xOverlap = (a: Box, b: Box) => overlap(a.x, a.x + a.width, b.x, b.x + b.width) > EPS
  const stacked = meas.cards.some((a, i) =>
    meas.cards.slice(i + 1).some((b) => yOverlap(a.box, b.box) && xOverlap(a.box, b.box)),
  )
  c.check(!stacked, `${page}: cards in one row overlap horizontally — not distinct columns`)
  const widest = maxSimultaneous(
    meas.cards.map((card) => [card.box.y, card.box.y + card.box.height]),
  )
  c.check(
    widest === expected,
    `${page}: ${widest} cards in its widest row, expected ${expected} columns`,
  )
}

/** The numbers the PR body records, one line per page per width. */
export function reportLine(page: string, width: number, r: PageReport): string {
  return `[${page} @${width}px] cards=${r.cards} costBlocks=${r.costBlocks} badges=${r.badges} minCardClearance=${fmt(r.minCardClearance)}px minGap=${fmt(r.minGap)}px badgeAlphas=[${r.alphas.join(",")}]`
}

function fmt(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : "n/a"
}

export type { Box }
