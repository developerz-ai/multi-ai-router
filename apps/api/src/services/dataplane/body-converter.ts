import { TranslationError } from "@multi-ai-router/core"
import type { ChatConversation, TranslationContext, TranslationPair } from "../translate"
import type { TranslationDrop } from "../translate/shared/drops"
import { isRecord } from "../translate/shared/is-record"
import type { ByteSpan } from "./body/scanner"
import { type ClientBody, createClientBody } from "./client-body"
import { messagesOf, serializeContinued, withoutEarlier } from "./continued-body"
import type { TranslatedTurn, TranslationMemory } from "./translation-memory"

/** This request's conversation, for a pair that can carry on from its last translated turn. */
export interface ConversationReuse {
  readonly memory: TranslationMemory
  /** Never shared between two router keys: it names whose transcript an entry is. */
  readonly key: string
  /** Where the client's messages stand in its body (`ScanResult.conversationSpan`). */
  readonly span: ByteSpan
}

export interface Converted {
  readonly body: Record<string, unknown>
  /** Set by a pair that can carry on: `body.input` then holds the items after `earlier` only. */
  readonly turn?: {
    readonly key: string
    readonly earlier: TranslatedTurn | undefined
    readonly conversation: ChatConversation
    readonly fresh: number
  }
}

/**
 * One client body into upstream bodies, one conversion per call. Toward a pair that can carry on
 * from an earlier turn, a message is converted on the turn that brought it and never again
 * (`translation-memory.ts`). What is sent is the same bytes either way.
 */
export interface BodyConverter {
  /** The body last converted. Without its earlier messages it still has every other field. */
  client(): ClientBody
  /** @throws TranslationError (400) naming the field by its place in what the client sent. */
  convert(pair: TranslationPair, shape: TranslationContext, drops: TranslationDrop[]): Converted
  /** `outgoing` is the converted body with this attempt's own fields applied. */
  serialize(outgoing: Record<string, unknown>, converted: Converted): Uint8Array
}

export function createBodyConverter(bytes: Uint8Array, reuse?: ConversationReuse): BodyConverter {
  const encoder = new TextEncoder()
  const whole = createClientBody(bytes)
  let client = whole

  /** Null when no earlier turn fits, or when the new messages are refused. */
  const carryOn = (
    pair: TranslationPair,
    shape: TranslationContext,
    earlier: TranslatedTurn | undefined,
    span: ByteSpan,
  ) => {
    const rest = earlier === undefined ? null : withoutEarlier(bytes, span, earlier.messages)
    if (rest === null) return null
    client = createClientBody(rest)
    try {
      return pair.continueFromParsed?.(client.request(pair.ingress), shape, earlier?.conversation)
    } catch (error) {
      if (error instanceof TranslationError) return null
      throw error
    }
  }

  return {
    client: () => client,
    convert(pair, shape, drops) {
      if (pair.continueFromParsed === undefined || reuse === undefined) {
        client = whole
        const body =
          pair.requestFromParsed === undefined
            ? pair.request(whole.json(), shape)
            : pair.requestFromParsed(whole.request(pair.ingress), shape)
        return { body: asBody(body, pair) }
      }
      // No account in it: the kept items follow from the messages alone (`ContinuedContext`), and
      // what an account's rules, seal or model change stands beside them, written anew each time.
      const key = `${reuse.key}|${pair.ingress}|${pair.egress}`
      let earlier = reuse.memory.recall(key)
      let next = carryOn(pair, shape, earlier, reuse.span)
      if (!next) {
        client = whole
        earlier = undefined
        drops.length = 0
        next = pair.continueFromParsed(whole.request(pair.ingress), shape, undefined)
      }
      const body = asBody(next.body, pair)
      const fresh = Array.isArray(body.input) ? body.input.length : 0
      return { body, turn: { key, earlier, conversation: next.conversation, fresh } }
    },
    serialize(outgoing, { turn }) {
      if (turn === undefined || reuse === undefined) return encoder.encode(JSON.stringify(outgoing))
      const { bytes: sent, items } = serializeContinued(outgoing, turn.fresh, turn.earlier)
      const messages = messagesOf(bytes, reuse.span)
      reuse.memory.remember(turn.key, { messages, items, conversation: turn.conversation })
      return sent
    },
  }
}

/**
 * A translator emits an object; anything else would mean a pair returning a body no upstream could
 * read, and asserting it here beats discovering it as a 400 from the provider on a body we wrote.
 */
function asBody(result: unknown, pair: TranslationPair): Record<string, unknown> {
  if (!isRecord(result)) {
    throw new TranslationError(`the ${pair.ingress} to ${pair.egress} conversion produced no body`)
  }
  return result
}
