import { Buffer } from "node:buffer"
import { decodeString } from "../../services/dataplane/body/decode"

/**
 * A forward walk over a body already known to be valid JSON (admission's scanner, or a translator's
 * own output), for the drivers that edit the conversation's history before their upstream sees it
 * (`gemini-thought-signature.ts`, `groq-foreign-reasoning.ts`). Nothing is parsed: a value the walk
 * does not need is stepped over by a tight byte loop, and only the members it names are visited.
 * Every walking function answers the index just past what it read, or `-1` for bytes that are not
 * the expected shape.
 */

export const QUOTE = 0x22
const BACKSLASH = 0x5c
const enc = new TextEncoder()
/** The bytes that end a bare literal or number: `,` `}` `]` and whitespace. */
const ENDS_LITERAL = new Uint8Array(256)
for (const b of [0x2c, 0x7d, 0x5d, 0x20, 0x0a, 0x0d, 0x09]) ENDS_LITERAL[b] = 1

export function afterSpace(bytes: Uint8Array, from: number): number {
  for (let i = from; ; i++) {
    const b = bytes[i]
    if (b !== 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09) return i
  }
}

/**
 * Just past the closing quote of the string opening at `at`: the next quote not escaped by an odd
 * run of backslashes, found by native search rather than a byte loop.
 */
export function skipString(bytes: Uint8Array, at: number): number {
  let from = at + 1
  for (;;) {
    const quote = bytes.indexOf(QUOTE, from)
    if (quote < 0) return -1
    let slash = quote - 1
    while (bytes[slash] === BACKSLASH) slash--
    if (((quote - 1 - slash) & 1) === 0) return quote + 1
    from = quote + 1
  }
}

/** Just past the value starting at `at`: a string, a container, or a bare literal. */
export function skipValue(bytes: Uint8Array, at: number): number {
  const first = bytes[at]
  if (first === QUOTE) return skipString(bytes, at)
  const n = bytes.length
  if (first !== 0x7b && first !== 0x5b) {
    let i = at
    while (i < n && !ENDS_LITERAL[bytes[i] ?? 0]) i++
    return i === at ? -1 : i
  }
  let depth = 0
  for (let i = at; i < n; i++) {
    const b = bytes[i]
    if (b === QUOTE) {
      i = skipString(bytes, i) - 1
      if (i < 0) return -1
    } else if (b === 0x7b || b === 0x5b) depth++
    else if ((b === 0x7d || b === 0x5d) && --depth === 0) return i + 1
  }
  return -1
}

/** Visits each member of the object opening at `open`; `visit` gets the key's span and the value. */
export function eachMember(
  bytes: Uint8Array,
  open: number,
  visit: (keyStart: number, keyEnd: number, value: number) => number,
): number {
  let i = afterSpace(bytes, open + 1)
  if (bytes[i] === 0x7d) return i + 1
  for (;;) {
    if (bytes[i] !== QUOTE) return -1
    const keyEnd = skipString(bytes, i)
    const colon = afterSpace(bytes, keyEnd)
    if (keyEnd < 0 || bytes[colon] !== 0x3a) return -1
    const end = visit(i, keyEnd, afterSpace(bytes, colon + 1))
    if (end < 0) return -1
    i = afterSpace(bytes, end)
    if (bytes[i] === 0x7d) return i + 1
    if (bytes[i] !== 0x2c) return -1
    i = afterSpace(bytes, i + 1)
  }
}

/** Visits each element of the array opening at `open`, with its position in the array. */
export function eachElement(
  bytes: Uint8Array,
  open: number,
  visit: (index: number, value: number) => number,
): number {
  let i = afterSpace(bytes, open + 1)
  if (bytes[i] === 0x5d) return i + 1
  for (let index = 0; ; index++) {
    const end = visit(index, i)
    if (end < 0) return -1
    i = afterSpace(bytes, end)
    if (bytes[i] === 0x5d) return i + 1
    if (bytes[i] !== 0x2c) return -1
    i = afterSpace(bytes, i + 1)
  }
}

export function isEmpty(bytes: Uint8Array, open: number): boolean {
  return bytes[afterSpace(bytes, open + 1)] === 0x7d
}

/**
 * Whether the string spanning `[start, end)` decodes to `expected`. The raw bytes are compared
 * first; only a longer spelling, which an escape makes, is decoded (`"role"` is `role`).
 */
export function stringIs(bytes: Uint8Array, start: number, end: number, raw: Uint8Array): boolean {
  const length = end - start
  if (length === raw.length) {
    for (let i = 0; i < length; i++) if (bytes[start + i] !== raw[i]) return false
    return true
  }
  if (length < raw.length || bytes.subarray(start, end).indexOf(BACKSLASH) < 0) return false
  try {
    return decodeString(Array.from(bytes.subarray(start + 1, end - 1))) === RAW_TEXT.get(raw)
  } catch {
    return false
  }
}

export interface Edit {
  /** Replaced span; `start === end` is an insertion. */
  readonly start: number
  readonly end: number
  readonly text: Uint8Array
}

/**
 * The body with the edits `visit` finds in each element object of the root `messages` array, spliced
 * in one copy; every other byte is the client's. `visit` gets the element's opening brace, adds its
 * edits in offset order and answers the index past the element. The same bytes back when there is
 * nothing to edit, or when the body is not the expected shape.
 */
export function editMessages(
  bytes: Uint8Array,
  visit: (open: number, edits: Edit[]) => number,
): Uint8Array {
  const root = afterSpace(bytes, 0)
  if (bytes[root] !== 0x7b) return bytes
  // The last of a repeated `messages` wins, as `JSON.parse` reads it.
  let edits: Edit[] = []
  const end = eachMember(bytes, root, (keyStart, keyEnd, value) => {
    if (!stringIs(bytes, keyStart, keyEnd, MESSAGES)) return skipValue(bytes, value)
    const found: Edit[] = []
    edits = found
    if (bytes[value] !== 0x5b) return skipValue(bytes, value)
    return eachElement(bytes, value, (_, element) =>
      bytes[element] === 0x7b ? visit(element, found) : skipValue(bytes, element),
    )
  })
  return end < 0 || edits.length === 0 ? bytes : splice(bytes, edits)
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

/** Whether the message member spanning `value..end` states `"assistant"`, under a `role` key. */
export function statesAssistant(bytes: Uint8Array, value: number, end: number): boolean {
  return bytes[value] === QUOTE && stringIs(bytes, value, end, ASSISTANT)
}

const RAW_TEXT = new Map<Uint8Array, string>()

/** A quoted name's raw bytes, for {@link stringIs}. */
export function quoted(name: string): Uint8Array {
  const raw = enc.encode(JSON.stringify(name))
  RAW_TEXT.set(raw, name)
  return raw
}

const MESSAGES = quoted("messages")
const ASSISTANT = quoted("assistant")
/** The key `statesAssistant` reads the value of. */
export const ROLE = quoted("role")
