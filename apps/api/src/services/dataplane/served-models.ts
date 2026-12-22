import { USAGE_OUTCOME_SUCCESS } from "@multi-ai-router/core"
import { resolveModel } from "../routing"
import type { UsageRecord } from "../usage"
import type { DispatcherDeps } from "./dispatcher-config"
import { FREE_MODEL } from "./free-select"
import { requestTerminalObserver } from "./request-terminal"
import type { RoutableAccount } from "./types"

/** Names remembered per replica; a bound on memory, not an operator knob. */
const MAX_NAMES = 4_096

type Answer = Pick<UsageRecord, "accountId" | "outcome" | "tokensOut">

/**
 * The requested names an upstream has answered for on this replica, for the `model` metric label: a
 * name only failures carry may be a string only its client knows, and each would mint a series.
 * Past the bound a new name is not kept.
 */
export function createAnsweredNames(names: readonly string[] = []) {
  const answered = new Set(names)
  /** Whether the name is known to be served, this record's own answer included. */
  return (model: string, record: Answer): boolean => {
    if (upstreamAnswered(record) && answered.size < MAX_NAMES) answered.add(model)
    return answered.has(model)
  }
}

/** Measured output is an answer too, on a stream that broke after it began. */
function upstreamAnswered({ accountId, outcome, tokensOut }: Answer): boolean {
  // No account: the router's own token estimate, which answers for any name.
  if (accountId === null) return false
  return outcome === USAGE_OUTCOME_SUCCESS || (tokensOut !== null && tokensOut > 0)
}

/**
 * Which requested names are models this deployment serves. Routing cannot say: an account that
 * declares no models admits any string a client types, and one that declares a family admits any
 * suffix. A name counts once an upstream has answered for it, when an account declares or aliases
 * it, or when an account's upstream lists it.
 */
export function createServedModels(deps: Pick<DispatcherDeps, "catalog" | "modelMetadata">) {
  const answered = createAnsweredNames([FREE_MODEL])

  const named = ({ id, snapshot }: RoutableAccount, model: string): boolean => {
    const { aliased, supported, strippedContextTag, upstreamModel } = resolveModel(snapshot, model)
    // Any context tag resolves to its base name, so a tagged one waits for an answer.
    if (!supported || strippedContextTag !== undefined) return false
    if (aliased || (snapshot.supportedModels ?? []).length > 0) return true
    // Compared again because the lookup ignores case, and each spelling would be a series.
    return deps.modelMetadata?.describe(id, upstreamModel)?.id === upstreamModel
  }

  return {
    /**
     * {@link requestTerminalObserver}, with the name judged first. Only as the request ends, when
     * its record says whether an upstream answered: a served request then looks nothing up.
     */
    terminalObserver(
      ...[input, progress, clock, onRequest]: Parameters<typeof requestTerminalObserver>
    ): ReturnType<typeof requestTerminalObserver> {
      const observe = requestTerminalObserver(input, progress, clock, onRequest)
      if (observe === undefined) return undefined
      return (record) => {
        const { model } = progress
        if (model !== null)
          progress.modelKnown =
            answered(model, record) ||
            // A fleet walk, for a name nothing answered: 10 us at 31 accounts, 45 us at 200.
            deps.catalog.accounts().some((account) => named(account, model))
        observe(record)
      }
    },
  }
}
