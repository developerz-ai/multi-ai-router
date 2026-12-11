import type { ProviderPriceCeiling } from "@multi-ai-router/core"
import type { FailureClassification } from "../../providers"
import type { ChainFailure } from "./chain-error"

/**
 * The client's answer to a refusal by the operator's price ceiling for this router key
 * (`OPENROUTER_MAX_PRICE_*`, `DispatchRuntime.priceCeiling`).
 * OpenRouter answers it `404 No endpoints found that satisfy the max price for this request`: true,
 * but it names neither the ceiling nor whose it is, and a `404` reads as "no such model" to a coding
 * agent. So the upstream's answer is restated as a `400` that names the model and the ceiling, in the
 * upstream's own error shape, which the relay re-renders into the client's dialect like any other.
 * It keeps the rank of an upstream answer (`chain-error.ts`): a cooling subscription's `429` later in
 * the chain still outranks it, since that account serves the model once it resets.
 *
 * Only for a key that carries a ceiling: without one the price was the client's own, and the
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
  const message = `${priceCeilingSentence(model, ceiling)}: no endpoint serves it at or under that price, or under a lower max_price the request set`
  const bodyText = JSON.stringify({
    error: { message, type: "invalid_request_error", code: "price_ceiling_exceeded" },
  })
  return {
    ...failure,
    upstream: {
      status: 400,
      headers: new Headers(),
      bodyText,
      contentType: "application/json",
    },
  }
}

/** The sentence both refusals open with, so a client reads one wording whichever one answered. */
export function priceCeilingSentence(model: string, ceiling: ProviderPriceCeiling): string {
  return `model ${JSON.stringify(model)} exceeds this router key's OpenRouter price ceiling (${describe(ceiling)})`
}

/** `$1/M in, $5/M out`: USD per million tokens, the unit `max_price` is stated in. */
export function describe(ceiling: ProviderPriceCeiling): string {
  const parts = [
    ceiling.prompt === undefined ? null : `$${ceiling.prompt}/M in`,
    ceiling.completion === undefined ? null : `$${ceiling.completion}/M out`,
  ]
  return parts.filter((part) => part !== null).join(", ")
}
