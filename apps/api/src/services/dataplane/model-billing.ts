import {
  type AccountBilling,
  BILLING_SPEND_ORDER,
  DEFAULT_ACCOUNT_BILLING,
} from "@multi-ai-router/core"
import type { Candidate } from "../routing"
import { accountLookup, type RoutingCatalog } from "./types"

/**
 * How `/v1/models` names a model's billing (`models.ts`): `billing_class`, the cheapest class
 * serving it now (else listing it), and `billing_classes`, every class that may serve it. Pure.
 */

export interface Cheapest {
  /** Among the accounts that serve the model right now. */
  readonly live?: AccountBilling
  /** Among every account listing it, live or not. */
  readonly any: AccountBilling
}

export function foldClass(
  current: Cheapest | undefined,
  billing: AccountBilling,
  live: boolean,
): Cheapest {
  const any = current === undefined ? billing : cheapestOf([current.any, billing])
  const liveClass = live
    ? current?.live === undefined
      ? billing
      : cheapestOf([current.live, billing])
    : current?.live
  return liveClass === undefined ? { any } : { live: liveClass, any }
}

export function classOf(cheapest: Cheapest): AccountBilling {
  return cheapest.live ?? cheapest.any
}

/** The earliest in `BILLING_SPEND_ORDER`. Never called empty: a listed model has an account. */
export function cheapestOf(classes: readonly AccountBilling[]): AccountBilling {
  return BILLING_SPEND_ORDER.find((billing) => classes.includes(billing)) ?? DEFAULT_ACCOUNT_BILLING
}

/** How the catalog says a candidate is billed — the column usage is priced by. */
export function billingIn(
  catalog: RoutingCatalog,
): (candidate: Pick<Candidate, "account">) => AccountBilling {
  const lookup = accountLookup(catalog)
  return (candidate) => lookup(candidate.account.id)?.billing ?? DEFAULT_ACCOUNT_BILLING
}

/** The distinct classes, in `BILLING_SPEND_ORDER`. */
export function spendOrdered(classes: ReadonlySet<AccountBilling>): AccountBilling[] {
  return BILLING_SPEND_ORDER.filter((billing) => classes.has(billing))
}
