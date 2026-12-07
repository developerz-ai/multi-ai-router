import type { VendProfile } from "@multi-ai-router/core"

/**
 * `generic-key` — a plain API key for a **non-LLM** platform, stored like every credential and
 * leased raw to apps whose router key is scoped to the pool (key vending,
 * docs/plans/2026/12/06/101-key-vending/overview.md). It is not a `ProviderDriver`: nothing here
 * addresses an inference request, and inference routing never selects one of these accounts (the
 * warm catalog leaves them out, `services/catalog/load.ts`).
 *
 * What the provider owns is the knowledge of the platforms it vends for: the presets below, which
 * the console offers so an operator pastes a key rather than reading API docs.
 */

/** A known platform's profile and endpoint, for the add form to fill itself from. */
export interface VendPreset {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly profile: VendProfile
}

/** Operator-facing, verbatim in the console beside the provider. */
export const GENERIC_KEY_REASON =
  "A plain API key for a non-LLM platform, leased to apps through POST /v1/leases. Never used for inference."

/**
 * Provenance: Kubeez's API docs (owner-supplied, 2026-12-06) — the key goes up raw in `X-API-Key`,
 * and `GET /v1/balance` answers `{ "credits": <number>, … }` without spending any.
 * Blast radius: a changed header name breaks every app's calls with the leased key (apps read the
 * header from the lease); a changed balance path or field only stops refill detection, which then
 * falls back to the bounded exhausted re-test.
 */
export const VEND_PRESETS: readonly VendPreset[] = [
  {
    id: "kubeez",
    name: "Kubeez",
    baseUrl: "https://api.kubeez.com",
    profile: {
      service: "kubeez",
      authHeader: "X-API-Key",
      authScheme: "raw",
      balance: { path: "/v1/balance", field: "credits" },
    },
  },
]
