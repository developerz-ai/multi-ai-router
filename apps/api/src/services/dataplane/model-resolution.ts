import { type BillingRule, selectAccounts } from "../routing"
import type { VerifiedKey } from "./auth/verifier"
import type { buildSnapshot } from "./snapshot"

/** Per model id, what each account listing it says the id resolves to. */
export type ResolutionWords = ReadonlyMap<string, ReadonlyMap<string, string | null>>

/**
 * What `id` resolves to under the account selection would hand a request for it now — the answer
 * for a name some account aliases. A last-rung metered alias otherwise spoke for a name the
 * subscriptions ahead of it serve as itself (prod 2026-12-14: `gpt-6.2-astra` listed as a DeepSeek
 * model). An account that serves the name without listing it (a passthrough) sends it as itself:
 * null. Undefined when nothing would serve it now (every account cooling): the fold stands.
 */
export function servingResolution(
  snapshot: ReturnType<typeof buildSnapshot>,
  key: VerifiedKey,
  id: string,
  words: ResolutionWords,
  billingRule?: BillingRule,
): string | null | undefined {
  const request = { sessionKey: "", model: id, keyScope: key.scope }
  const selection = selectAccounts(snapshot, request, { billingRule })
  const head = selection.ok ? selection.candidates[0]?.account : undefined
  return head === undefined ? undefined : (words.get(id)?.get(head.id) ?? null)
}
