import { type AccountSnapshot, type BillingRule, resolveModel } from "../routing"

/** What the router remembers of one account's models, for its own probes. In memory, per replica. */
export interface ProbeHistory {
  /** The model that last completed a chat request here, a client's or a probe's own. */
  readonly answered?: string
  /** Models whose probe failed since then, oldest first. */
  readonly failed: readonly FailedProbe[]
}

export interface FailedProbe {
  readonly model: string
  /** The upstream refused the ping itself (a retired model, a body it will not take). */
  readonly refused: boolean
}

export const NO_PROBES: ProbeHistory = { failed: [] }

export interface ProbeModel {
  readonly model: string
  readonly source: "last-answered" | "declared" | "provider-default"
  /**
   * What is known of the account's other models, and so whose failure this one's would be: with one
   * still `untried` it is the model's; with enough or all of them `failed` it is the account's.
   * `refused`: each refused its own ping, or there is no other.
   */
  readonly others: "untried" | "failed" | "refused"
}

/** Different models failing in a row before a failure counts against the account. */
const MODELS_BEFORE_STRIKE = 3

/**
 * The model that last answered, then the account's own declared list in the operator's order; the
 * provider's default only when it declares none, because a shipped default goes stale when a vendor
 * retires a model (prod 2026-11-05: `MiniMax-M2`).
 *
 * A model whose probe failed is not asked again while another is untried: one hanging model, asked 93
 * times in a row, kept a working account out for 16.5 hours (prod 2026-12-22). Once every one has
 * failed they take turns ({@link nextTurn}).
 *
 * The third model in a row to fail speaks for the account, so a dead one with a long list backs off
 * instead of being asked about every name on it first. A refused ping is no evidence either way.
 *
 * A model the account may not be billed for is not asked about: a probe is billed like a request.
 */
export function probeModel(
  account: AccountSnapshot,
  models: Readonly<Record<string, string>>,
  history: ProbeHistory = NO_PROBES,
  billingRule?: BillingRule,
): ProbeModel | undefined {
  const names = namesToAsk(account, models, history, billingRule)
  const failed = history.failed.filter(({ model }) => names.includes(model))
  const untried = names.filter((name) => !failed.some(({ model }) => model === name))
  const model = untried[0] ?? nextTurn(failed)?.model
  if (model === undefined) return undefined

  const others = failed.filter((probe) => probe.model !== model)
  const broken = others.filter(({ refused }) => !refused).length
  return {
    model,
    source:
      model === history.answered
        ? "last-answered"
        : account.supportedModels?.includes(model) === true
          ? "declared"
          : "provider-default",
    others:
      broken + 1 < MODELS_BEFORE_STRIKE && untried.some((name) => name !== model)
        ? "untried"
        : others.every(({ refused }) => refused)
          ? "refused"
          : "failed",
  }
}

function namesToAsk(
  account: AccountSnapshot,
  models: Readonly<Record<string, string>>,
  history: ProbeHistory,
  billingRule: BillingRule | undefined,
): readonly string[] {
  const declared = account.supportedModels ?? []
  const fallback = declared.length > 0 ? undefined : models[account.provider]
  return [
    ...new Set([history.answered, ...declared, fallback].filter((name) => name !== undefined)),
  ].filter((name) => {
    const { supported, upstreamModel } = resolveModel(account, name)
    return supported && billingRule?.(account, upstreamModel) == null
  })
}

/**
 * The oldest failure among the models that hang or break, and after each round of those the model
 * whose refusal is oldest: a refusal can pass too, and asking only the ones that hang would never
 * find out.
 */
function nextTurn(failed: readonly FailedProbe[]): FailedProbe | undefined {
  const roundDone =
    failed.findLastIndex(({ refused }) => refused) < failed.findIndex(({ refused }) => !refused)
  return failed.find(({ refused }) => refused === roundDone) ?? failed[0]
}

/** Each model there is to ask refused its ping, and nothing has answered here since. */
export function everyModelRefused(
  account: AccountSnapshot,
  models: Readonly<Record<string, string>>,
  history: ProbeHistory,
  billingRule?: BillingRule,
): boolean {
  const refused = new Set(history.failed.filter((probe) => probe.refused).map(({ model }) => model))
  return namesToAsk(account, models, history, billingRule).every((name) => refused.has(name))
}

/** A model that answers clears every failure before it: the account serves. */
export function probeAnswered(history: ProbeHistory, model: string): ProbeHistory {
  return history.answered === model && history.failed.length === 0
    ? history
    : { answered: model, failed: [] }
}

export function probeFailed(history: ProbeHistory, probe: FailedProbe): ProbeHistory {
  return {
    ...history,
    failed: [...history.failed.filter(({ model }) => model !== probe.model), probe],
  }
}
