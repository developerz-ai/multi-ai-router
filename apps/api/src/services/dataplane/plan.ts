import {
  DEFAULT_OPENAI_CHAT_CEILING,
  type Dialect,
  type EgressMode,
  isRouterError,
  type OpenAiChatCeiling,
  type RouterError,
} from "@multi-ai-router/core"
import type { ClaudeSdkDriver, DriverAccount, ProviderDriver } from "../../providers"
import type { Candidate } from "../routing"
import {
  DEFAULT_RESPONSES_EGRESS,
  type ResponsesEgressRules,
  type TranslationPair,
} from "../translate"
import { upstreamCountTokensUrl, upstreamEmbeddingsUrl, upstreamUrl } from "./egress/endpoint"
import { type EgressRejection, resolveEgress } from "./egress/mode"
import type { DispatchRuntime } from "./runtime"
import {
  accountLookup,
  type RoutableAccount,
  type RoutingCatalog,
  type UpstreamOperation,
} from "./types"

/**
 * Turning routing's ordered candidates into attempts this build can actually dispatch.
 *
 * Routing selects an Account by id and metadata and deliberately knows nothing about drivers or
 * dialects (docs/idea/01-architecture.md, dependency rule 4). So the egress decision happens here,
 * **before** any dispatch: a candidate whose dialect pair has no translator, whose provider has no
 * driver, or whose endpoint does not resolve is dropped from the chain rather than attempted and
 * failed. Failing over to the next candidate is exactly the right answer to "this one cannot serve
 * it" — and if none can, the reason surfaces instead of a generic error.
 *
 * A chain is free to mix modes. An anthropic request over a pool holding one Anthropic account and
 * one OpenAI-compatible account plans a passthrough attempt followed by a translated one, in the
 * order routing chose — which is why the conversion is carried per candidate rather than decided
 * once for the request.
 *
 * The `operation` narrows the same walk rather than forking it: a `count-tokens` request plans over
 * exactly the candidates that can count and an `embeddings` one over exactly those that can embed,
 * and a candidate that cannot is dropped here like any other unservable one — so a pool holding one
 * Anthropic account and four Claude subscriptions still counts, and one holding a single OpenAI key
 * beside them still embeds, off the one account that can.
 *
 * A Claude subscription asked to count is the one candidate that is dropped **and remembered**: it
 * cannot be asked upstream, so there is no URL and no subprocess to spend — but the request is
 * still answerable, by the router's own labelled estimate. The plan records that as
 * {@link CandidatePlan.estimable} and leaves the chain empty, so the refusal path can decide
 * between the estimate and the named `503` without asking this module a second question.
 *
 * It is also free to mix **transports**. `kind` is the seam: an HTTP candidate carries the URL it is
 * addressed at, a Claude subscription carries the `CLAUDE_CONFIG_DIR` its subprocess runs against,
 * and nothing else in the chain has to ask which is which. Resolving both here means the same class
 * of operator misconfiguration — no base URL, no config directory — is caught at the same point, by
 * the driver that owns the answer, before a request is spent on it.
 */

/** What both transports carry. `kind` below decides what each carries on top of it. */
interface ServablePlan {
  readonly candidate: Candidate
  readonly account: RoutableAccount
  /**
   * The dialect this attempt speaks: the account's own on the HTTP path, translated or not, and the
   * one the SDK is re-synthesized into on the Agent-SDK path.
   */
  readonly dialect: Dialect
  /** The model name this account expects. Identity unless its alias map renames it. */
  readonly upstreamModel: string
  /**
   * Which spelling of the openai-chat output ceiling this account accepts, for the conversion that
   * writes one. Resolved here beside the model because it is the same kind of fact — what this
   * particular upstream calls something — and because two accounts in one chain can disagree.
   */
  readonly chatCeiling: OpenAiChatCeiling
  /** What this account's Responses surface demands of a written body. Same kind of fact. */
  readonly responsesEgress: ResponsesEgressRules
  /** Whether a written openai-chat body keeps the client's `cache_control`. Same kind of fact. */
  readonly cacheControl: boolean
  /**
   * The conversion this attempt runs, or null when the client already speaks the dialect this
   * attempt answers in. On the passthrough path that null is load-bearing: there is deliberately no
   * translator at all, because a same-dialect body is opaque bytes with no schema behind them. On
   * the Agent-SDK path it only means no conversion is needed — the body is read either way.
   */
  readonly translation: TranslationPair | null
  /**
   * How this attempt reaches the upstream. It lands on the `UsageRecord`, where it is what makes a
   * `router_overhead_seconds` regression attributable to a path rather than to the router at large.
   */
  readonly egressMode: EgressMode
}

/** Addressed over HTTP: a URL, a credential, and a body forwarded to it. */
export interface HttpServableCandidate extends ServablePlan {
  readonly kind: "http"
  readonly driver: ProviderDriver
  readonly url: URL
}

/**
 * Served by the Claude Agent SDK. There is no URL and no credential the router holds: the config
 * directory is where the subscription's own credentials live, and the SDK is the only thing that
 * reads them (docs/idea/11-anthropic-agent-sdk.md §3).
 */
export interface SdkServableCandidate extends ServablePlan {
  readonly kind: "sdk"
  readonly driver: ClaudeSdkDriver
  readonly configDir: string
}

export type ServableCandidate = HttpServableCandidate | SdkServableCandidate

export interface CandidatePlan {
  /** In failover order. Empty when nothing in the chain can be served. */
  readonly servable: readonly ServableCandidate[]
  /** Why the first unservable candidate was unservable. The error surfaced when none survive. */
  readonly rejection: EgressRejection | null
  /** A candidate whose own endpoint failed to resolve — an operator misconfiguration. */
  readonly endpointError: RouterError | null
  /**
   * The capped key's pre-check refused an OpenRouter candidate on its listed price (`overCeiling`).
   * Optional, and absent means none was refused: a plan assembled elsewhere says nothing about it.
   */
  readonly priceRefusal?: RouterError | null
  /**
   * The scope holds nothing but Claude subscriptions, so the request can be answered by the
   * router's own labelled estimate.
   *
   * True only when **every** candidate was a subscription asked to count and **none** of them
   * could be reached by a provider that states a counting endpoint. A scope holding one
   * Anthropic-dialect account beside four subscriptions counts off that account instead, and a
   * scope holding an OpenAI account beside them is refused by name — neither is estimable, and
   * neither sets this flag.
   *
   * Optional, and absent means "not estimable": a plan assembled elsewhere — a fixture, a test —
   * says nothing about the estimate, and the safe answer to an unsaid thing is no.
   */
  readonly estimable?: boolean
}

/**
 * Where this attempt is addressed.
 *
 * Only a **passthrough** candidate ever reaches the two operation-specific builders — `resolveEgress`
 * refuses every other mode for them — so by the time one is called, the account is known to speak a
 * dialect that states the endpoint, and neither builder has to take a dialect it would only assert
 * against.
 */
function urlFor(
  operation: UpstreamOperation,
  driver: ProviderDriver,
  account: DriverAccount,
  dialect: Dialect,
): URL {
  switch (operation) {
    case "count-tokens":
      return upstreamCountTokensUrl(driver, account)
    case "embeddings":
      return upstreamEmbeddingsUrl(driver, account)
    case "messages":
      return upstreamUrl(driver, account, dialect)
  }
}

export function planCandidates(
  candidates: readonly Candidate[],
  catalog: RoutingCatalog,
  ingress: Dialect,
  operation: UpstreamOperation = "messages",
  overCeiling?: DispatchRuntime["overCeiling"],
): CandidatePlan {
  // The catalog's own id index: no per-request map of the whole fleet (02.8).
  const accountOf = accountLookup(catalog)
  const servable: ServableCandidate[] = []
  let rejection: EgressRejection | null = null
  let endpointError: RouterError | null = null
  let priceRefusal: RouterError | null = null
  // How many candidates were asked to count, and how many of them could only be answered by an
  // estimate. The scope is estimable only when the two are the same number — a scope holding one
  // OpenAI account beside four subscriptions is not a subscription-only scope, and is refused by
  // name rather than answered with an estimate.
  const counting = operation === "count-tokens"
  let asked = 0
  let estimated = 0

  for (const candidate of candidates) {
    const account = accountOf(candidate.account.id)
    if (account === undefined) continue
    // A capped key's model OpenRouter lists above the ceiling: refused here, never called.
    const overPrice = overCeiling?.(account.driver.provider, candidate.upstreamModel) ?? null
    if (overPrice !== null) {
      priceRefusal ??= overPrice
      continue
    }
    if (counting) asked += 1

    const egress = resolveEgress(ingress, account, operation)
    if (egress.mode === "rejected") {
      rejection ??= egress
      continue
    }

    // A Claude subscription asked to count: nothing upstream can answer it, so there is no URL to
    // address and no subprocess to spawn. It is dropped from the chain like any other unservable
    // candidate, and remembered so the scope can be answered by the router's own estimate.
    if (egress.mode === "estimate") {
      if (counting) estimated += 1
      continue
    }

    // A converted request takes the **account's** dialect, not the client's: the body is rewritten,
    // so it has to arrive in the shape it was rewritten into.
    const plan: ServablePlan = {
      candidate,
      account,
      dialect: egress.mode === "passthrough" ? egress.dialect : egress.to,
      // Routing already applied the alias map once; applying it again would chain aliases.
      upstreamModel: candidate.upstreamModel,
      // The SDK renders into Anthropic Messages and never into openai-chat, so it is asked nothing
      // here and carries the default rather than a value some later reader might believe.
      chatCeiling:
        egress.mode === "agent-sdk"
          ? DEFAULT_OPENAI_CHAT_CEILING
          : egress.driver.resolveChatCeiling(account.driver),
      responsesEgress:
        egress.mode === "agent-sdk"
          ? DEFAULT_RESPONSES_EGRESS
          : egress.driver.resolveResponsesEgress(account.driver),
      cacheControl:
        egress.mode !== "agent-sdk" && egress.driver.carriesCacheControl?.(account.driver) === true,
      translation: egress.mode === "passthrough" ? null : egress.pair,
      egressMode: egress.mode,
    }

    try {
      servable.push(
        egress.mode === "agent-sdk"
          ? {
              ...plan,
              kind: "sdk",
              driver: egress.driver,
              configDir: egress.driver.resolveConfigDir(account),
            }
          : {
              ...plan,
              kind: "http",
              driver: egress.driver,
              url: urlFor(operation, egress.driver, account.driver, plan.dialect),
            },
      )
    } catch (error) {
      // Both resolvers throw a `RouterError` naming the account. One unusable endpoint — or one
      // subscription account with no config directory — must not take the rest of the chain down.
      if (isRouterError(error)) {
        endpointError ??= error
        continue
      }
      throw error
    }
  }

  return {
    servable,
    rejection,
    endpointError,
    priceRefusal,
    estimable: counting && estimated > 0 && estimated === asked,
  }
}

/**
 * A body the router rewrote with `stream: true` because the surface answers only as SSE
 * (`ResponsesEgressRules.requireStream`). A same-dialect body is the client's own and keeps the
 * client's own headers (non-negotiable 10).
 */
export function forcesUpstreamStream(servable: ServableCandidate): boolean {
  return servable.translation !== null && servable.responsesEgress.requireStream
}
