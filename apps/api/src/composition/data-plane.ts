import type { Env } from "../config/env"
import type { DataPlaneRoutesDeps } from "../routes/v1"
import type { Runtime } from "./runtime-types"

/**
 * What `/v1/**` is mounted with, out of the composed runtime.
 *
 * Here rather than inline in `main.ts`, which no test can import: a composition test that wires these
 * by hand proves its own wiring. 2.108.3 published no account's own price because `main.ts` wrapped
 * the price lookup and dropped the account, while every test handed the lookup over whole.
 */
export function dataPlaneDeps(
  runtime: Runtime,
  env: Pick<Env, "serverIdleTimeoutSeconds" | "vend">,
): DataPlaneRoutesDeps {
  return {
    verifier: runtime.verifier,
    dispatcher: runtime.dispatcher,
    catalog: runtime.catalog,
    health: runtime.health,
    // `GET /v1/catalog` only: a size and a price beside each reachable model. Both warm, both
    // read synchronously — the listing never touches Postgres.
    models: runtime.models,
    prices: runtime.prices.lookup,
    billingRule: runtime.billingRule,
    // `GET /v1/providers` only, and the one listing that does: one bounded, indexed read.
    keyUsage: runtime.keyUsage,
    serverIdleTimeoutSeconds: env.serverIdleTimeoutSeconds,
    // Requests refused before dispatch still count in router_requests_total.
    onUndispatched: (sample) => runtime.metrics.observeRequest(sample),
    // Key vending: `/v1/leases` and the pool status/events streams.
    vend: {
      leases: runtime.vend.leases,
      events: runtime.vend.events,
      keepaliveSeconds: env.vend.eventsKeepaliveSeconds,
    },
  }
}
