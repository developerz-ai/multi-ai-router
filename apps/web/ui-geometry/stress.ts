// The fixture's stress inputs must actually RENDER. A geometry gate that
// measures a cell reading "$0.00" proves nothing about a five-digit spend, and
// an id rename in the fixture's usage join degrades to exactly that silently.
// Pure like rules.ts: handed a measurement, a Checker and the expectations.
import type { Checker, PageMeas } from "./geometry"

export interface StressExpectation {
  /** Cards the fixture defines for this surface, summed across the page's groups. */
  readonly cards: number
  /** Substrings that must each appear in some card's cost-block text. */
  readonly figures: readonly { readonly label: string; readonly text: string }[]
  /** The STORED card must show two non-zero figures (metered and notional). */
  readonly storedCardNotZero: boolean
}

const ZERO = "$0.00"

export function assertStress(
  c: Checker,
  page: string,
  meas: PageMeas,
  expected: StressExpectation,
): void {
  const cards = meas.cards
  c.check(
    cards.length === expected.cards,
    `${page}: rendered ${cards.length} cards, fixture defines ${expected.cards}`,
  )
  for (const figure of expected.figures) {
    c.check(
      cards.some((r) => r.costBlockText?.includes(figure.text) === true),
      `${page}: stress cell "${figure.label}" never rendered ${figure.text} — the fixture's usage join no longer reaches it (id renamed on one side?)`,
    )
  }
  if (expected.storedCardNotZero) {
    const stored = cards.filter((r) => r.badges.some((b) => b.text.toLowerCase() === "stored"))
    c.check(stored.length > 0, `${page}: no STORED card to hold the metered+notional stress on`)
    for (const row of stored) {
      const text = row.costBlockText ?? ""
      const amounts = text.match(/\$[\d,]+(?:\.\d+)?/g) ?? []
      c.check(
        amounts.length >= 2 && amounts.every((a) => a !== ZERO),
        `${page}: STORED card cost block "${text}" does not show two non-${ZERO} figures (metered and notional)`,
      )
    }
  }
}
