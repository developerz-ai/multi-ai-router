import type { AccountBilling, Dialect } from "@multi-ai-router/core"
import { resolveEgress } from "./egress/mode"
import { cheapestOf } from "./model-billing"
import type { RoutableAccount } from "./types"

/**
 * How `/v1/models` names the dialect to ask for a model in (`preferred_dialect`): the ingress whose
 * request loses least on the way to the accounts serving it, so a client need not guess from the
 * model's name which vendor and wire are behind it. Pure, and read from configuration alone: a
 * cooldown never moves it, or a client would change wire in the middle of a conversation.
 */

/**
 * What each account dialect is best asked in. Its own, except openai-responses: an encrypted
 * reasoning item belongs to the account that issued it, and passthrough never opens a body, so a
 * Responses transcript that fails over carries an item the next account refuses. The Anthropic
 * ingress seals the item to its account and leaves it out for any other
 * (`crypto/reasoning-seal.ts`), and it also fits a translated body to what the ChatGPT backend takes.
 */
const LEAST_LOSS: Readonly<Record<Dialect, Dialect>> = {
  anthropic: "anthropic",
  "openai-chat": "openai-chat",
  "openai-responses": "anthropic",
}

export interface DialectPreference {
  readonly billing: AccountBilling
  readonly dialect: Dialect
}

/** What one account asks for: the same for every model it lists, so a listing works it out once. */
export function dialectOffered(
  account: RoutableAccount,
  billing: AccountBilling = account.billing,
): DialectPreference | undefined {
  const spoken = spokenBy(account)
  return spoken === undefined ? undefined : { billing, dialect: LEAST_LOSS[spoken] }
}

/** One more account serving the model: the class spent first decides, then the first account. */
export function foldDialect(
  current: DialectPreference | undefined,
  offered: DialectPreference | undefined,
): DialectPreference | undefined {
  if (current === undefined || offered === undefined) return current ?? offered
  return cheapestOf([current.billing, offered.billing]) === current.billing ? current : offered
}

/** The dialect a request reaches this account in, by the decision the request path itself takes. */
function spokenBy(account: RoutableAccount): Dialect | undefined {
  const egress = resolveEgress("anthropic", account)
  if (egress.mode === "passthrough") return egress.dialect
  return egress.mode === "translate" || egress.mode === "agent-sdk" ? egress.to : undefined
}
