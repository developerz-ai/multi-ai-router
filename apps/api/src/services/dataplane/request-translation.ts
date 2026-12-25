import type { Logger } from "../../logging/logger"
import type { TranslationContext } from "../translate/translation-pair"
import type { RequestBody } from "./body/read"
import type { ResolvedSessionKey } from "./body/session"
import type { DispatchOptions, TranslationOptions } from "./dispatcher-config"
import { createTranslatedRequestBody, type TranslatedRequestBody } from "./translate-body"
import { createTranslationDropLog, dropReporter } from "./translation-drop-log"
import { createTranslationMemory } from "./translation-memory"
import type { DataPlaneClock } from "./types"

/**
 * The per-request half of `TranslationContext`, assembled from the injected clock and the
 * operator's translation options. The per-candidate members (`chatCeiling`, `responsesEgress`,
 * `cacheControl`, `reasoningSeal`) stay out: they vary per Account and are reapplied per attempt
 * (`translate-body.ts`), while these are fixed once the body and its routing fields are known.
 */
export function requestTranslation(
  startedAt: Date,
  model: string,
  requestId: string,
  options?: TranslationOptions,
): TranslationContext {
  return {
    // Injected clock: identical recorded bodies convert to identical bytes.
    created: Math.floor(startedAt.getTime() / 1000),
    model,
    fallbackId: requestId,
    defaultMaxTokens: options?.defaultMaxTokens,
    maximumPendingBytes: options?.maximumPendingBytes,
    thinkingDefaultModels: options?.thinkingDefaultModels,
  }
}

export interface RequestToTranslate {
  readonly body: RequestBody
  readonly model: string
  readonly session: ResolvedSessionKey
  readonly startedAt: Date
  readonly requestId: string
  readonly keyId: string
  readonly log: Logger | undefined
}

/**
 * One per dispatcher: it owns what translation keeps between requests — the drops already warned
 * about, and the last turn of each conversation.
 */
export function createRequestTranslator(
  options: Pick<DispatchOptions, "translation" | "translationDropLogWindowMs">,
  clock: Pick<DataPlaneClock, "elapsed">,
): (request: RequestToTranslate) => {
  readonly translation: TranslationContext
  readonly translated: TranslatedRequestBody
} {
  const now = () => clock.elapsed()
  const dropLog = createTranslationDropLog({ windowMs: options.translationDropLogWindowMs, now })
  const reuse = options.translation?.reuse
  const memory = reuse === undefined ? undefined : createTranslationMemory(reuse, now)

  return ({ body, model, session, startedAt, requestId, keyId, log }) => {
    const translation = requestTranslation(startedAt, model, requestId, options.translation)
    const span = body.fields.conversationSpan
    const translated = createTranslatedRequestBody(
      body.bytes,
      translation,
      // `warn`: the caller was answered without something it sent (06-protocol-translation.md).
      dropReporter(dropLog, log, keyId),
      // An unbound session names no conversation: nothing to carry on from, nothing to keep.
      memory === undefined || span === null || session.source === "unbound"
        ? undefined
        : { memory, key: `${keyId}|${session.key}`, span },
    )
    return { translation, translated }
  }
}
