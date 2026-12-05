import type { AccountBalanceView } from "./api/balance"
import { formatRelative, formatTimestamp } from "./format"

/** What the balance line of an account says, and the hover that explains it. */
export interface BalanceLine {
  readonly text: string
  readonly title: string
  readonly stale: boolean
}

/**
 * The provider's own number in its own currency. An unknown code still renders, as the amount and
 * the code side by side, rather than throwing the whole card away.
 */
export function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount)
  } catch {
    return `${amount.toFixed(2)} ${currency}`
  }
}

/**
 * The balance line. Never a zero for a balance nobody read: `unknown` is the word, because "$0.00"
 * on an account the router never measured reads as "out of money".
 */
export function describeBalance(
  balance: AccountBalanceView | undefined,
  nowMs: number,
): BalanceLine {
  if (balance === undefined || balance.kind === "unsupported")
    return { text: "unknown", title: "This provider exposes no balance API.", stale: false }
  if (balance.kind === "unknown")
    return {
      text: "unknown",
      title: "The provider has not stated a balance for this account yet.",
      stale: false,
    }

  const amounts = balance.amounts
    .map(({ available, currency }) => formatMoney(available, currency))
    .join(" · ")
  const age = formatRelative(balance.fetchedAt, nowMs)
  return {
    text: `${amounts} left · ${balance.stale ? `stale, ${age}` : age}`,
    title: `Read from the provider at ${formatTimestamp(balance.fetchedAt)}${
      balance.stale ? ". Stale: the last reads have not succeeded." : "."
    }`,
    stale: balance.stale,
  }
}
