import type { ChatConversation } from "../translate"

/**
 * The last translated turn of each conversation, so the next turn translates its new messages only.
 *
 * An agent resends its whole transcript on every step and adds a message or two at the end. Parsing,
 * validating, converting and serializing the ones already done was most of what a long translated
 * request cost, and it grew with the transcript. What is kept is bytes: the client's messages, to
 * prove the next transcript begins with them, and the upstream items they became.
 *
 * Nothing here is needed for a correct answer: an entry that is missing, old or no longer a prefix
 * costs one full translation. It is per process, in memory, never written anywhere and never logged,
 * bounded in bytes over all conversations, and dropped once the conversation has been silent for
 * `idleMs` (docs/idea/07-security.md).
 */
export interface TranslatedTurn {
  /** What the client sent between the brackets of its message array, without trailing whitespace. */
  readonly messages: Uint8Array
  /** The upstream items they became, serialized, comma-separated, without brackets. */
  readonly items: Uint8Array
  readonly conversation: ChatConversation
}

export interface TranslationMemory {
  recall(key: string): TranslatedTurn | undefined
  remember(key: string, turn: TranslatedTurn): void
}

export interface TranslationMemoryOptions {
  /** `TRANSLATION_REUSE_MAX_BYTES`. */
  readonly maxBytes: number
  /** `TRANSLATION_REUSE_IDLE_SECONDS` in ms. */
  readonly idleMs: number
}

interface Kept {
  readonly turn: TranslatedTurn
  readonly bytes: number
  readonly at: number
}

export function createTranslationMemory(
  options: TranslationMemoryOptions,
  now: () => number,
): TranslationMemory {
  // Insertion order is age: `remember` always re-inserts, so the first entry is the oldest.
  const kept = new Map<string, Kept>()
  let held = 0
  let sweeping: ReturnType<typeof setTimeout> | undefined

  const forget = (key: string): void => {
    const entry = kept.get(key)
    if (entry === undefined) return
    kept.delete(key)
    held -= entry.bytes
  }

  /** Runs without traffic too: a transcript must not outlive its window because nobody else asks. */
  const sweep = (): void => {
    sweeping = undefined
    for (const [key, entry] of kept) {
      const left = entry.at + options.idleMs - now()
      if (left > 0) {
        sweeping = setTimeout(sweep, left)
        sweeping.unref()
        return
      }
      forget(key)
    }
  }

  return {
    recall(key) {
      const entry = kept.get(key)
      return entry !== undefined && now() - entry.at < options.idleMs ? entry.turn : undefined
    },
    remember(key, turn) {
      forget(key)
      // The views keep their whole buffers alive, so the buffers are what is counted.
      const bytes =
        turn.messages.buffer.byteLength +
        turn.items.buffer.byteLength +
        turn.conversation.instructions.reduce((sum, text) => sum + text.length, 0)
      if (bytes > options.maxBytes) return
      kept.set(key, { turn, bytes, at: now() })
      held += bytes
      for (const oldest of kept.keys()) {
        if (held <= options.maxBytes) break
        forget(oldest)
      }
      if (sweeping === undefined) sweep()
    },
  }
}
