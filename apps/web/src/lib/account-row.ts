import type { AccountHero } from "./account-card"
import type { QuotaWindowView } from "./api/types"
import {
  describeQuotaWindowStatic,
  orderedQuotaWindows,
  type QuotaWindowStatic,
} from "./quota-windows"

// The Accounts list row's words (#665). Pure, and derived from what the card already computes —
// the hero and the quota windows — so a row can never say something its card does not.

/**
 * The card hero's headline as one inline phrase: "back in 47m", "1h 5m left", "Needs top-up".
 * Only a countdown gains words, because a bare "47m" in a row of figures reads as anything; an
 * exhausted account has no countdown to gain them (`describeHero` decides that, not this).
 */
export function heroPhrase(hero: AccountHero): string {
  if (hero.trust === "unknown") return "back time unknown"
  if (!hero.countdown) return hero.headline
  const figure = `${hero.trust === "estimated" ? "~" : ""}${hero.headline}`
  return hero.kind === "cooling" ? `back in ${figure}` : `${figure} left`
}

/** How many window bars a row has room for: the 5h and 7d ones when an account has them. */
const ROW_WINDOWS = 2

/** The first windows in display order, and how many more only the detail pane shows. */
export function rowWindows(windows: readonly QuotaWindowView[]): {
  readonly shown: readonly QuotaWindowStatic[]
  readonly more: number
} {
  const ordered = orderedQuotaWindows(windows)
  return {
    shown: ordered.slice(0, ROW_WINDOWS).map(describeQuotaWindowStatic),
    more: Math.max(0, ordered.length - ROW_WINDOWS),
  }
}
