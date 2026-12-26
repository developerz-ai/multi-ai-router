import { PriceCeilingExceededError, type ProviderPriceCeiling } from "@multi-ai-router/core"
import type { FailureClassification } from "../../providers"
import { PRICE_WAY_OUT } from "./billing-rule"
import type { ChainFailure } from "./chain-error"
import { priceCeilingSentence } from "./price-ceiling"

/**
 * The client's answer to a refusal by the operator's price ceiling (`OPENROUTER_MAX_PRICE_*`,
 * `DispatchRuntime.priceCeiling`) that only OpenRouter could give, because the price was not known
 * here: a model listed since the last price read, a dearer endpoint of a cheap one.
 * OpenRouter answers it `404 No endpoints found that satisfy the max price for this request`: true,
 * but it names neither the ceiling nor whose it is, and a `404` reads as "no such model" to a coding
 * agent. So it is restated as what the billing rule says of a price it does know (`billing-rule.ts`):
 * a `400` with the model, the ceiling and the way out, and the same `model-unsupported` signal. Its
 * `code` is its own, `price_ceiling_exceeded`: clients have been told OpenRouter's refusal by it since
 * the ceiling exists, and the rule's, which calls nobody, by `invalid_request`.
 * It keeps the rank of an upstream answer (`chain-error.ts`): a cooling subscription's `429` later in
 * the chain still outranks it, since that account serves the model once it resets.
 *
 * Only for a request that carries a ceiling: without one the price was the client's own, and the
 * upstream's sentence is relayed as it came. Pure.
 */
export function priceCeilingFailure(
  failure: ChainFailure | null,
  classification: FailureClassification | null,
  ceiling: ProviderPriceCeiling | null | undefined,
  model: string,
): ChainFailure | null {
  if (failure?.kind !== "upstream" || classification?.priceCeiling !== true) return failure
  if (ceiling === null || ceiling === undefined) return failure
  const refusal = `${priceCeilingSentence(model, ceiling)}: no endpoint serves it at or under that price, or under a lower max_price the request set`
  return {
    kind: "router",
    error: new PriceCeilingExceededError(
      `no account serves model ${JSON.stringify(model)} — ${refusal}; ${PRICE_WAY_OUT}`,
      { detail: { signal: "model-unsupported" } },
    ),
  }
}
