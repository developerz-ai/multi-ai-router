import type { AccountRow } from "@multi-ai-router/db"
import { providerCatalogSweep } from "../../providers"
import { type AdminResult, ok } from "../admin/result"
import type { ListedAt } from "../models"
import type { BillingRule } from "../routing"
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
 * - **Touch a Claude subscription** (the SDK owns that catalog) or **an Account whose
 *   `auto_add_models` is off**.
 * - **Copy an aggregator's catalog.** On a `declared`-sweep provider the operator picks the models, so
 *   only a newer version of one the Account names joins (`services/models/model-line.ts`), beside the
 *   older one, which stays. It is a name on a list: no request moves to it until a client asks for it.
 * - **Add what the account may not be billed for** (`dataplane/billing-rule.ts`): no request for it is
 *   served there. One whose price is not known yet waits for the tick after the price list names it.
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
  /** When the upstream published each of them, for a `declared` provider. */
  readonly listedAt: ListedAt
}

/** The ids to add; empty means no write at all. */
export function planAutoAdd(input: AutoAddInput): readonly string[] {
  if (!input.autoAddModels) return []
  if (input.transport !== "http") return []
  return extensionOf(input, input.listed, newerOnly(input))
}

/** What limits this Account's extension to newer versions; absent, every listed id may join. */
function newerOnly(input: Pick<AutoAddInput, "catalogSweep" | "listedAt">): ListedAt | undefined {
  return input.catalogSweep === "declared" ? input.listedAt : undefined
}

/** Adds what {@link planAutoAdd} allows through the writer; resolves to the ids that landed. */
export type ModelAutoAdder = (
  account: AccountRow,
  listed: readonly string[],
  listedAt?: ListedAt,
) => Promise<AdminResult<readonly string[]>>

export function createModelAutoAdder(
  writer: Pick<SupportedModelsWriter, "write">,
  billingRule?: BillingRule,
): ModelAutoAdder {
  return async (account, fresh, listedAt = new Map()) => {
    const listed = fresh.filter((id) => billingRule?.(account, id) == null)
    const catalogSweep = providerCatalogSweep(account.provider)
    const add = planAutoAdd({
      ...account,
      transport: describeProvider(account.provider).transport,
      catalogSweep,
      listed,
      listedAt,
    })
    if (add.length === 0) return ok([])
    const written = await writer.write(
      account.id,
      { kind: "extend", add, newerOnly: newerOnly({ catalogSweep, listedAt }) },
      "catalog-sweep",
    )
    return written.ok ? ok(written.value.change.added) : written
  }
}
