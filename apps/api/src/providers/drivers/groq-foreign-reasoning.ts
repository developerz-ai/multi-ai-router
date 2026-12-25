import { Buffer } from "node:buffer"
import {
  type Edit,
  eachMember,
  editMessages,
  quoted,
  ROLE,
  skipValue,
  statesAssistant,
  stringIs,
} from "./body-walk"

/**
 * Another vendor's reasoning, taken out of the history Groq is sent.
 *
 * A client replays each assistant turn with whatever fields its answer came with, so one turn served
 * by OpenRouter (`reasoning_details`) or by a vendor of the DeepSeek dialect (`reasoning_content`)
 * leaves a field Groq refuses in every later turn: `400 'messages.2' : for 'role:assistant' the
 * following must be satisfied[('messages.2' : property 'reasoning_details' is unsupported)]`, a round
 * trip and a failover each time. It names one property per refusal, so both go. Groq never read either
 * field, so nothing it would have used is lost.
 *
 * Provenance: Groq's published request type names one reasoning field on an assistant message,
 * `reasoning`, for models that reason (`ChatCompletionAssistantMessageParam`,
 * github.com/groq/groq-typescript, and console.groq.com/docs/reasoning, read 2026-12-25). That one is
 * kept. Blast radius: if Groq starts to read one of these, its models miss that part of the history
 * until the name leaves this list; any other refused field still moves the request to the next vendor
 * (`groq:unsupported-field`).
 */
const REFUSED = [quoted("reasoning_content"), quoted("reasoning_details")]
/** What both names start with, so a history with neither costs one native substring scan. */
const MARKER = new TextEncoder().encode('"reasoning_')
const NOTHING = new Uint8Array(0)

/** Pure; every byte but the removed members is the client's, and the same bytes with none to remove. */
export function dropForeignReasoning(bytes: Uint8Array): Uint8Array {
  if (!Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(MARKER)) return bytes
  return editMessages(bytes, (open, edits) => readMessage(bytes, open, edits))
}

function readMessage(bytes: Uint8Array, open: number, edits: Edit[]): number {
  const removed: Edit[] = []
  let assistant = false
  let keptEnd = open + 1
  /** The run of refused members under way: its first key, or `-1`, and where its last value ends. */
  let runStart = -1
  let runEnd = -1
  const end = eachMember(bytes, open, (keyStart, keyEnd, value) => {
    const end = skipValue(bytes, value)
    if (REFUSED.some((name) => stringIs(bytes, keyStart, keyEnd, name))) {
      if (runStart < 0) runStart = keyStart
      runEnd = end
      return end
    }
    // The run goes with the comma after it.
    if (runStart >= 0) removed.push({ start: runStart, end: keyStart, text: NOTHING })
    runStart = -1
    keptEnd = end
    if (stringIs(bytes, keyStart, keyEnd, ROLE)) assistant = statesAssistant(bytes, value, end)
    return end
  })
  // A run that closes the message goes with the comma before it.
  if (runStart >= 0) removed.push({ start: keptEnd, end: runEnd, text: NOTHING })
  if (end >= 0 && assistant) edits.push(...removed)
  return end
}
