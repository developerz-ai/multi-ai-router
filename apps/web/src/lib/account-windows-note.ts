import type { HeroKind } from "./account-card"
import type { AccountView } from "./api/types"
import { isVendAccount } from "./vend-status"

// When an account has no quota bars worth drawing, the words that stand in for them. Shared by the
// card (the long form) and the list row (the short form), so the two never disagree about why an
// account shows no windows.

export interface WindowsNote {
  /** A list cell: "metered", "windows unknown". */
  readonly short: string
  /** A card row, and the list cell's hover. */
  readonly long: string
}

export function windowsNote(account: AccountView, heroKind: HeroKind): WindowsNote | null {
  // A leased key has no windows, models or token traffic: the pool's Key vending section has it.
  if (isVendAccount(account)) {
    return {
      short: "leased to apps",
      long: "leased to apps · leases on its pool's Key vending section",
    }
  }
  if ((account.availability?.quotaWindows ?? []).length === 0) {
    return account.billing === "metered"
      ? { short: "metered", long: "metered · no quota windows" }
      : { short: "no windows", long: "no quota windows reported" }
  }
  // A dead login's last readings are stale; the hero already says what to do.
  if (heroKind === "reauth") {
    return { short: "windows unknown", long: "windows unknown until reconnected" }
  }
  return null
}
