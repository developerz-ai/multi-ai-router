/**
 * The key-vending errors (`POST /v1/leases` and friends) — split from `errors.ts`, which keeps the
 * routing and upstream failures. Re-exported from there. The vending refusals that share a meaning
 * with inference reuse those classes: cooling `429` is `QuotaExhaustedError`, all exhausted `402`
 * is `CreditsExhaustedError`, out of scope `403` is `ScopeViolationError`.
 */

import { RouterError } from "./errors-base"

/** The named pool does not exist. `404`. */
export class PoolNotFoundError extends RouterError {
  readonly code = "pool_not_found"
  readonly status = 404
}

/** No lease has that id, or it belongs to another router key — the two read the same. `404`. */
export class LeaseNotFoundError extends RouterError {
  readonly code = "lease_not_found"
  readonly status = 404
}

/** The lease ran past its TTL or was released; take a new one. `410`. */
export class LeaseExpiredError extends RouterError {
  readonly code = "lease_expired"
  readonly status = 410
}

/**
 * A lease pinned to one account (`accountId`) that cannot be handed out at all: the account is
 * `needs_reauth` or `disabled`, so its key is known dead or withdrawn. `409`. Cooling and exhausted
 * accounts *are* pinnable — reading an existing job's status spends nothing.
 */
export class LeaseAccountUnavailableError extends RouterError {
  readonly code = "lease_account_unavailable"
  readonly status = 409
}
