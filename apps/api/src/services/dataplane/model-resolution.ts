import { listableModels } from "../models"
import { type AccountSnapshot, selectAccounts } from "../routing"
import type { VerifiedKey } from "./auth/verifier"
import type { ReachableModelsCatalog } from "./models"
import type { buildSnapshot } from "./snapshot"

/**
 * What `id` resolves to under the account selection would hand a request for it now — the answer
 * for a name whose accounts disagree. A last-rung metered alias otherwise spoke for a name the
 * subscriptions ahead of it serve as itself (prod 2026-12-14: `gpt-6.2-astra` listed as a DeepSeek
 * model). Undefined when nothing would serve it now (every account cooling): the fold stands.
 */
export function servingResolution(
  snapshot: ReturnType<typeof buildSnapshot>,
  key: VerifiedKey,
  id: string,
  models: ReachableModelsCatalog,
): string | null | undefined {
  const selection = selectAccounts(snapshot, { sessionKey: "", model: id, keyScope: key.scope })
  const head = selection.ok ? selection.candidates[0]?.account : undefined
  if (head === undefined) return undefined
  return resolutionUnder(head, id, models)
}

/** What `id` resolves to on `account`'s own listing: its alias map or its catalog's word, else null. */
function resolutionUnder(
  account: AccountSnapshot,
  id: string,
  models: ReachableModelsCatalog,
): string | null {
  const listed = listableModels(account, models?.modelsOf(account.id) ?? [])
  return listed.find((model) => model.id === id)?.resolvedModel ?? null
}
