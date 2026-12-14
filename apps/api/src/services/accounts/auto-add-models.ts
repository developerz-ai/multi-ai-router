import type { AccountRow } from "@multi-ai-router/db"
import { providerCatalogSweep } from "../../providers"
import { type AdminResult, ok } from "../admin/result"
import { describeProvider, type ProviderTransport } from "./providers"
import { extensionOf, type SupportedModelsState } from "./supported-models"
import type { SupportedModelsWriter } from "./supported-models-writer"

/**
 * **New models a provider lists become routable without anyone pressing "Discover models".**
 *
 * The hourly `model_catalog_refresh` sweep hands each Account's fresh listing here. Owner decision
 * 2026-11-30: a catalog that refreshed `supported_models` itself was ruled out because it could
 * *remove* names mid-deployment; this one only adds, so the 2026-11-15 failure (a hand-added id
 * dropped by a listing that never carried it) cannot recur through it.
 *
 * What it never does, each for its own reason:
 *
 * - **Write onto an empty list.** Empty is passthrough (or the provider's model family); a first
 *   list would narrow the account to what one listing said.
 * - **Bring back an id the operator removed** while the removal is remembered
 *   (`supported_models_removed`, `MODEL_REMOVAL_MEMORY_DAYS`).
 * - **Touch a Claude subscription** (the SDK owns that catalog), **a `declared`-sweep provider** (an
 *   aggregator the operator curates by hand), or **an Account whose `auto_add_models` is off**.
 *
 * Listed ids and `supportedModels` are both upstream-side, so the alias map is not consulted.
 * The decision ({@link planAutoAdd}) is pure; the write is the one writer's `extend`, which re-runs
 * the same rule under the row lock, so an edit landing between the listing and the write wins.
 */

export interface AutoAddInput extends SupportedModelsState {
  readonly autoAddModels: boolean
  /** The provider's transport: only `http` Accounts have a listing this applies to. */
  readonly transport: ProviderTransport
  readonly catalogSweep: "all" | "declared"
  /** Upstream-side ids from this tick's listing. */
  readonly listed: readonly string[]
}

/** The ids to add; empty means no write at all. */
export function planAutoAdd(input: AutoAddInput): readonly string[] {
  if (!input.autoAddModels) return []
  if (input.transport !== "http" || input.catalogSweep === "declared") return []
  return extensionOf(input, input.listed)
}

/** Adds what {@link planAutoAdd} allows through the writer; resolves to the ids that landed. */
export type ModelAutoAdder = (
  account: AccountRow,
  listed: readonly string[],
) => Promise<AdminResult<readonly string[]>>

export function createModelAutoAdder(writer: Pick<SupportedModelsWriter, "write">): ModelAutoAdder {
  return async (account, listed) => {
    const add = planAutoAdd({
      ...account,
      transport: describeProvider(account.provider).transport,
      catalogSweep: providerCatalogSweep(account.provider),
      listed,
    })
    if (add.length === 0) return ok([])
    const written = await writer.write(account.id, { kind: "extend", add }, "catalog-sweep")
    return written.ok ? ok(written.value.change.added) : written
  }
}
