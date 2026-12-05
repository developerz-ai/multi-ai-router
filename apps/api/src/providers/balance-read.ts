import type { DriverAccount } from "./types"

/**
 * A provider that states an account's prepaid balance on an endpoint of its own declares how to ask
 * and how to read the answer here — on the driver, so the service that does the fetch never names a
 * provider (non-negotiable 12). Every member is pure; the fetch, the timer and the lock live in
 * `services/models/balance-read.ts` and `scheduler/tasks/balance-read.ts`.
 *
 * A balance is a display fact, never a routing one: what takes an Account out of rotation is the
 * upstream's own refusal (`credits-exhausted`), not a number this read saw.
 */
export interface ProviderBalanceRead {
  /** The balance endpoint, or `null` where this Account's credential must not be sent there. */
  url(account: DriverAccount): URL | null
  /** Zod at the boundary: `null` for a shape this build cannot read, never a partial reading. */
  read(body: unknown): readonly BalanceAmount[] | null
}

/** One currency's balance, as the provider states it. */
export interface BalanceAmount {
  /** ISO 4217 as the provider spells it (`USD`, `CNY`). */
  readonly currency: string
  /** What can still be spent. May be negative where the provider lets a balance go into debt. */
  readonly available: number
}
