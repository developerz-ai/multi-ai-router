import { formatMoney } from "./account-balance"
import { describeHero, spendCapLeft, tightestWindow } from "./account-card"
import { heroPhrase } from "./account-row"
import type { AccountView } from "./api/types"
import { formatUtilization, quotaWindowLabel } from "./quota-windows"
import { describeLoginExpiry, isSubscriptionLogin } from "./subscription-login"
import { liveWindows } from "./window-liveness"

/**
 * What is left of an account, as one short phrase beside its status: "42% of 7d left", "$4.20 left",
 * "back in 47m". The card's own answers, minus its countdowns to a refill: somebody choosing an
 * account asks how much is there. Null where the console knows nothing, which is not a fault.
 */
export function accountLeft(account: AccountView, nowMs: number): string | null {
  const loginLost =
    isSubscriptionLogin(account) && describeLoginExpiry(account, nowMs).kind === "expired"
  const hero = describeHero({ account, loginLost }, nowMs)
  if (hero.kind === "disabled") return null
  if (hero.kind !== "routable") return heroPhrase(hero)

  const window = tightestWindow(liveWindows(account.availability?.quotaWindows ?? [], nowMs))
  if (window !== null) {
    const cap = spendCapLeft(window)
    if (cap !== null) return `${cap.left} of ${cap.limit} left`
    const share = formatUtilization(Math.max(0, 1 - window.utilization))
    return `${share} of ${quotaWindowLabel(window.window)} left`
  }
  if (account.balance?.kind !== "read" || account.balance.amounts.length === 0) return null
  const amounts = account.balance.amounts.map((money) =>
    formatMoney(money.available, money.currency),
  )
  return `${amounts.join(" · ")} left`
}
