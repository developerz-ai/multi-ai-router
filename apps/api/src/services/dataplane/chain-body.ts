import {
  disableThinkingForForcedTool,
  keepThinkingForRequiredModel,
} from "./body/forced-tool-thinking"
import { withProviderPreferences } from "./body/provider-preferences"
import { rewriteModel } from "./body/read"
import type { ChainContext } from "./chain"
import { sessionCacheKey } from "./egress/cache-key-header"
import { modelOutputCeiling } from "./model-output-ceiling"
import type { ServableCandidate } from "./plan"
import type { AccountReasoningSeal } from "./reasoning-seal-context"

/**
 * The body this account gets. Passthrough: identical bytes, unless routing renamed the model — the
 * account's alias map, or a stripped context tag (`routing/context-tag.ts`) — the one edit a
 * passthrough body ever receives, plus `thinking: disabled` beside a forced tool choice for a vendor
 * that thinks by default, and a dummy signature on a foreign tool call for a vendor that refuses one
 * unsigned (`ProviderDriver.signForeignToolCalls`). Translate: rebuilt field by field,
 * which a Claude subscription also takes since the SDK's prompt is built from Anthropic-shaped
 * bytes either way.
 *
 * Last, on either path, an Account's standing `provider` preferences, for a surface that reads them
 * (`body/provider-preferences.ts`), and the router key's price ceiling (`runtime.priceCeiling`):
 * the client's own fields win, except over the ceiling, which a client may only tighten. With
 * neither the bytes above go unchanged.
 *
 * @throws TranslationError when a translated body has a field with no target representation.
 */
export function bodyFor(ctx: ChainContext, servable: ServableCandidate): Uint8Array | null {
  const shaped = shapedBodyFor(ctx, servable)
  if (shaped === null || servable.kind !== "http") return shaped
  // Either path: another vendor's tool call in the history, signed for an upstream that refuses it
  // unsigned (Gemini 3). Same bytes back for a body with no tool calls or only signed ones.
  const body = servable.driver.signForeignToolCalls?.(shaped) ?? shaped
  const preferences = servable.account.driver.providerPreferences ?? null
  const ceiling = ctx.runtime.priceCeiling ?? null
  if (
    (preferences === null && ceiling === null) ||
    servable.driver.acceptsProviderPreferences?.(servable.account.driver) !== true
  )
    return body
  return withProviderPreferences(body, preferences, ceiling)
}

function shapedBodyFor(ctx: ChainContext, servable: ServableCandidate): Uint8Array | null {
  const pair = servable.translation
  if (pair !== null) {
    const translated = ctx.translated.bodyFor(
      pair,
      servable.upstreamModel,
      servable.chatCeiling,
      pair.egress === "anthropic"
        ? modelOutputCeiling(
            ctx.modelMetadata,
            servable.candidate.account.id,
            servable.upstreamModel,
          )
        : undefined,
      servable.responsesEgress,
      keysPromptCache(servable)
        ? {
            fallback: routerCacheKey(ctx, servable),
            sessionId:
              servable.kind === "http" &&
              servable.driver.keysSessionByBody?.(servable.account.driver) === true,
          }
        : undefined,
      reasoningSealFor(ctx, servable),
      servable.cacheControl,
    )
    return pair.egress === "anthropic" && translated !== null
      ? keepThinkingFor(ctx, servable, translated)
      : translated
  }
  if (ctx.bodyBytes.length === 0) return null
  const named =
    ctx.modelSpan === null || servable.upstreamModel === ctx.runtime.model
      ? ctx.bodyBytes
      : rewriteModel(ctx.bodyBytes, ctx.modelSpan, servable.upstreamModel)
  // The second passthrough edit: a vendor that thinks by default ignores a forced tool unless the
  // body states thinking off (`body/forced-tool-thinking.ts`) — except on a model that refuses
  // thinking off, where the edit runs the other way. Real Anthropic is never asked.
  if (requiresThinking(servable)) return keepThinkingFor(ctx, servable, named)
  if (servable.kind === "http" && servable.driver.thinkingOnByDefault?.(servable.account.driver)) {
    return disableThinkingForForcedTool(named)
  }
  return named
}

function requiresThinking(servable: ServableCandidate): boolean {
  return (
    servable.kind === "http" &&
    servable.driver.requiresThinking?.(servable.account.driver, servable.upstreamModel) === true
  )
}

/** Reported, because a stated `disabled` the client or translator wrote did not reach the vendor. */
function keepThinkingFor(
  ctx: ChainContext,
  servable: ServableCandidate,
  bytes: Uint8Array,
): Uint8Array {
  if (!requiresThinking(servable)) return bytes
  const kept = keepThinkingForRequiredModel(bytes)
  if (kept !== bytes)
    ctx.log?.info("thinking kept on: this model refuses thinking disabled", {
      accountId: servable.account.id,
      model: servable.upstreamModel,
    })
  return kept
}

/**
 * The session-derived `prompt_cache_key` for a surface that keys its prompt cache per conversation —
 * by a header (`ResponsesEgressRules.cacheKeyHeader`, Codex) or by the body alone
 * (`ProviderSurface.bodyCacheKey`, OpenAI's platform, OpenRouter); undefined for every other
 * upstream, whose body is left as the translator wrote it. Translated bodies only: a same-dialect
 * body is the client's bytes and keeps whatever key the client wrote (non-negotiable 10).
 */
export function routerCacheKey(ctx: ChainContext, servable: ServableCandidate): string | undefined {
  if (servable.translation === null || !keysPromptCache(servable)) return undefined
  const { apiKeyId, sessionKey, sessionKeySource } = ctx.runtime
  return sessionCacheKey(apiKeyId, sessionKey, sessionKeySource)
}

function keysPromptCache(servable: ServableCandidate): boolean {
  if (servable.responsesEgress.cacheKeyHeader !== undefined) return true
  return (
    servable.kind === "http" &&
    servable.driver.keysPromptCacheByBody?.(servable.account.driver) === true
  )
}

/** The selected account's reasoning seal, for a translated attempt; undefined without a sealer. */
export function reasoningSealFor(
  ctx: Pick<ChainContext, "runtime">,
  servable: ServableCandidate,
): AccountReasoningSeal | undefined {
  const sealer = ctx.runtime.reasoningSealer
  if (sealer === undefined || servable.translation === null) return undefined
  const accountId = servable.account.id
  return { accountId, seal: sealer.forAccount(accountId) }
}
