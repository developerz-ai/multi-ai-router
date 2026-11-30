import { Buffer } from "node:buffer"
import {
  eachElement,
  eachMember,
  isEmpty,
  QUOTE,
  quoted,
  skipValue,
  stringIs,
} from "./gemini-signature-json"

/**
 * A tool call Gemini did not make, signed so Gemini 3 takes it.
 *
 * Gemini 3 refuses a request whose current turn replays a function call without its thought
 * signature (`400 "Function call is missing a thought_signature in functionCall parts"`). A call
 * another vendor's model made has none, so once one failover lands a Groq or OpenRouter tool call in
 * the client's history, every later turn walks Gemini first and is refused there for the life of the
 * conversation (prod 2026-11-30, v2.83.1: 16 on `gemini-3.8-flash`, all after a Gemini `503` failed
 * the chain over). A translated body never carries one either: no translator writes `extra_content`.
 *
 * Provenance: ai.google.dev/gemini-api/docs/thought-signatures (now served from
 * aistudio.google.com/docs), FAQ "transferring history from another model / injecting custom function
 * calls" (read 2026-11-30): such calls carry the dummy `skip_thought_signature_validator` in the
 * signature field, and only the **first** function call of each step is validated. The
 * OpenAI-compatibility surface carries that field as `tool_calls[].extra_content.google.thought_signature`,
 * on the first call of a parallel set only (docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures,
 * Chat Completions example). Google warns a dummy costs reasoning quality; the alternative is a `400`.
 * Blast radius: if Google drops the dummy, the `400` is still classified provider-scoped (`gemini.ts`)
 * and the chain moves to another vendor, as before this edit.
 */
const enc = new TextEncoder()
const DUMMY = '"skip_thought_signature_validator"'
const SIGNATURE = `"thought_signature":${DUMMY}`
const GOOGLE_MEMBER = `"google":{${SIGNATURE}}`
const EXTRA_MEMBER = `"extra_content":{${GOOGLE_MEMBER}}`
/** Each edit's bytes, encoded once: `[alone in an empty object, before another member]`. */
const INTO_GOOGLE = [enc.encode(SIGNATURE), enc.encode(`${SIGNATURE},`)] as const
const INTO_EXTRA = [enc.encode(GOOGLE_MEMBER), enc.encode(`${GOOGLE_MEMBER},`)] as const
const INTO_CALL = [enc.encode(EXTRA_MEMBER), enc.encode(`${EXTRA_MEMBER},`)] as const
const DUMMY_VALUE = enc.encode(DUMMY)
/** Written over an `extra_content` or a `google` stated as anything but an object. */
const EXTRA_VALUE = enc.encode(`{${GOOGLE_MEMBER}}`)
const GOOGLE_VALUE = enc.encode(`{${SIGNATURE}}`)

const MARKER = enc.encode('"tool_calls"')
/** The only escape that can spell `tool_calls` another way (it has no `/` or control byte). */
const UNICODE_ESCAPE = enc.encode("\\u")
const MESSAGES = quoted("messages")
const ROLE = quoted("role")
const ASSISTANT = quoted("assistant")
const TOOL_CALLS = quoted("tool_calls")
const EXTRA_CONTENT = quoted("extra_content")
const GOOGLE = quoted("google")
const THOUGHT_SIGNATURE = quoted("thought_signature")

interface Edit {
  /** Replaced span; `start === end` is an insertion. */
  readonly start: number
  readonly end: number
  readonly text: Uint8Array
}

interface Span {
  readonly start: number
  readonly end: number
}

/**
 * What a member stated, as `JSON.parse` would read it (the last of a repeated key wins): absent,
 * read as an object, or stated as anything else (`replace`), which the edit writes over whole.
 */
type Stated<T> = null | T | { readonly replace: Span }

interface ObjectRead {
  readonly open: number
  readonly empty: boolean
}
interface GoogleRead extends ObjectRead {
  /** `signed`, or the span of an empty or non-string value to replace, or absent. */
  readonly signature: null | "signed" | Span
}
interface ExtraRead extends ObjectRead {
  readonly google: Stated<GoogleRead>
}
interface CallRead extends ObjectRead {
  readonly extra: Stated<ExtraRead>
}

/**
 * Each assistant message of the root `messages` array whose first tool call has no signature gets
 * the dummy there: inserted where a member is missing, and written over in place where the signature
 * is anything but a non-empty string or `extra_content` / `google` is anything but an object. A first call already signed is Gemini's own, later calls are never read, and every other
 * byte is the client's. Pure: no clock, no I/O, nothing parsed; the edits are spliced in one copy.
 *
 * The path is exact: root object, the member whose decoded key is `messages`, each direct element
 * object of that array, its own `role` and `tool_calls`, the first element of that array, and that
 * call's own `extra_content.google.thought_signature`. A step-shaped object anywhere else (a tool's
 * JSON Schema `default`, a message's metadata) is the client's. A key is decoded only when its bytes
 * are longer than the plain spelling, which only an escape makes; otherwise raw bytes are compared.
 * Every value off the path is stepped over by a tight byte loop without being recorded, so the body
 * is walked once (non-negotiable 8: `bin/bench-gemini-signature`). A body with neither a plain
 * `"tool_calls"` nor any `\u` escape (the only way to spell that key otherwise) costs two native
 * substring scans and comes back as the same bytes, as does one that is not the expected shape.
 */
export function signForeignToolCalls(bytes: Uint8Array): Uint8Array {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (!buffer.includes(MARKER) && !buffer.includes(UNICODE_ESCAPE)) return bytes
  let i = 0
  while (bytes[i] === 0x20 || bytes[i] === 0x0a || bytes[i] === 0x0d || bytes[i] === 0x09) i++
  if (bytes[i] !== 0x7b) return bytes
  let edits: Edit[] = []
  const end = eachMember(bytes, i, (keyStart, keyEnd, value) => {
    if (!stringIs(bytes, keyStart, keyEnd, MESSAGES)) return skipValue(bytes, value)
    const found: Edit[] = []
    edits = found
    if (bytes[value] !== 0x5b) return skipValue(bytes, value)
    return eachElement(bytes, value, (_, element) =>
      bytes[element] === 0x7b ? readMessage(bytes, element, found) : skipValue(bytes, element),
    )
  })
  return end < 0 || edits.length === 0 ? bytes : splice(bytes, edits)
}

function readMessage(bytes: Uint8Array, open: number, found: Edit[]): number {
  let assistant = false
  let first: CallRead | null = null
  const end = eachMember(bytes, open, (keyStart, keyEnd, value) => {
    if (stringIs(bytes, keyStart, keyEnd, ROLE)) {
      const end = skipValue(bytes, value)
      assistant = bytes[value] === QUOTE && stringIs(bytes, value, end, ASSISTANT)
      return end
    }
    if (!stringIs(bytes, keyStart, keyEnd, TOOL_CALLS)) return skipValue(bytes, value)
    first = null
    if (bytes[value] !== 0x5b) return skipValue(bytes, value)
    return eachElement(bytes, value, (index, element) => {
      if (index > 0 || bytes[element] !== 0x7b) return skipValue(bytes, element)
      const read = readCall(bytes, element)
      first = read.read
      return read.end
    })
  })
  const edit = end >= 0 && assistant && first !== null ? signatureEdit(first) : null
  if (edit !== null) found.push(edit)
  return end
}

function readCall(bytes: Uint8Array, open: number): { end: number; read: CallRead } {
  let extra: Stated<ExtraRead> = null
  const end = eachMember(bytes, open, (keyStart, keyEnd, value) => {
    if (!stringIs(bytes, keyStart, keyEnd, EXTRA_CONTENT)) return skipValue(bytes, value)
    if (bytes[value] !== 0x7b) {
      const end = skipValue(bytes, value)
      extra = { replace: { start: value, end } }
      return end
    }
    let google: Stated<GoogleRead> = null
    const extraEnd = eachMember(bytes, value, (gStart, gEnd, gValue) => {
      if (!stringIs(bytes, gStart, gEnd, GOOGLE)) return skipValue(bytes, gValue)
      if (bytes[gValue] !== 0x7b) {
        const end = skipValue(bytes, gValue)
        google = { replace: { start: gValue, end } }
        return end
      }
      const read = readGoogle(bytes, gValue)
      google = read.read
      return read.end
    })
    extra = { open: value, empty: isEmpty(bytes, value), google }
    return extraEnd
  })
  return { end, read: { open, empty: isEmpty(bytes, open), extra } }
}

function readGoogle(bytes: Uint8Array, open: number): { end: number; read: GoogleRead } {
  let signature: GoogleRead["signature"] = null
  const end = eachMember(bytes, open, (keyStart, keyEnd, value) => {
    const end = skipValue(bytes, value)
    if (!stringIs(bytes, keyStart, keyEnd, THOUGHT_SIGNATURE)) return end
    // Anything but a non-empty string, a container included, is written over whole.
    signature = bytes[value] === QUOTE && end - value > 2 ? "signed" : { start: value, end }
    return end
  })
  return { end, read: { open, empty: isEmpty(bytes, open), signature } }
}

/**
 * The dummy, written into the innermost of `extra_content.google` the first call states as an
 * object; a level stated as anything else (`null`, a scalar, an array) is written over whole.
 */
function signatureEdit(call: CallRead): Edit | null {
  const { extra } = call
  if (extra === null) return insert(call, INTO_CALL)
  if ("replace" in extra) return { ...extra.replace, text: EXTRA_VALUE }
  const { google } = extra
  if (google === null) return insert(extra, INTO_EXTRA)
  if ("replace" in google) return { ...google.replace, text: GOOGLE_VALUE }
  const { signature } = google
  if (signature === "signed") return null
  if (signature === null) return insert(google, INTO_GOOGLE)
  return { ...signature, text: DUMMY_VALUE }
}

function insert(into: ObjectRead, texts: readonly [Uint8Array, Uint8Array]): Edit {
  return { start: into.open + 1, end: into.open + 1, text: texts[into.empty ? 0 : 1] }
}

/** Edits, already in offset order from the forward walk, spliced into one unzeroed copy. */
function splice(bytes: Uint8Array, edits: readonly Edit[]): Uint8Array {
  let size = bytes.length
  for (const edit of edits) size += edit.text.length - (edit.end - edit.start)
  const out = Buffer.allocUnsafe(size)
  let from = 0
  let to = 0
  for (const edit of edits) {
    out.set(bytes.subarray(from, edit.start), to)
    to += edit.start - from
    out.set(edit.text, to)
    to += edit.text.length
    from = edit.end
  }
  out.set(bytes.subarray(from), to)
  return out
}
