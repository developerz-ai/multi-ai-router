import { isWhitespace } from "./body/primitive"
import type { ByteSpan } from "./body/scanner"
import type { TranslatedTurn } from "./translation-memory"

/**
 * The bytes around a conversation's already translated messages: cutting them out of what the
 * client sent, and putting their translation back into what the upstream gets.
 */

const COMMA = 44
const SEPARATOR = new Uint8Array([COMMA])
const encoder = new TextEncoder()

/** The messages of a body, without the whitespace after the last one. */
export function messagesOf(body: Uint8Array, span: ByteSpan): Uint8Array {
  let end = span.end
  while (end > span.start && isWhitespace(body[end - 1] ?? 0)) end--
  return body.subarray(span.start, end)
}

/**
 * The body with the messages of `earlier` taken out, or null when it does not begin with exactly
 * those bytes and a new message after them. The routing scan has already proved the body valid
 * JSON, so equal bytes followed by a comma are the same messages, whole.
 */
export function withoutEarlier(
  body: Uint8Array,
  span: ByteSpan,
  earlier: Uint8Array,
): Uint8Array | null {
  const end = span.start + earlier.length
  if (earlier.length === 0 || end >= span.end) return null
  if (Buffer.compare(body.subarray(span.start, end), earlier) !== 0) return null
  let next = end
  while (next < span.end && isWhitespace(body[next] ?? 0)) next++
  if (body[next] !== COMMA) return null
  return Buffer.concat([body.subarray(0, span.start), body.subarray(next + 1)])
}

/**
 * `JSON.stringify(body)`, byte for byte, with the items of `earlier` standing before the last
 * `fresh` entries of its `input`; what the router put in front of the conversation stays in front.
 * `items` is the conversation's own part of that `input`, a view: a transcript is copied once.
 */
export function serializeContinued(
  body: Readonly<Record<string, unknown>>,
  fresh: number,
  earlier: TranslatedTurn | undefined,
): { readonly bytes: Uint8Array; readonly items: Uint8Array } {
  const input = body.input as readonly unknown[]
  const lead = elements(input.slice(0, input.length - fresh))
  const done = earlier?.items ?? NOTHING
  const added = elements(input.slice(input.length - fresh))

  const before: string[] = []
  const after: string[] = []
  let fields = before
  for (const [key, value] of Object.entries(body)) {
    if (key === "input") fields = after
    else if (value !== undefined) fields.push(`${JSON.stringify(key)}:${JSON.stringify(value)}`)
  }
  const head = [encoder.encode(`{${[...before, '"input":['].join(",")}`), lead]
  if (lead.length > 0 && done.length + added.length > 0) head.push(SEPARATOR)
  const conversation =
    done.length > 0 && added.length > 0 ? [done, SEPARATOR, added] : [done, added]
  const tail = encoder.encode(`${["]", ...after].join(",")}}`)

  const bytes = Buffer.concat([...head, ...conversation, tail])
  const start = head.reduce((sum, part) => sum + part.length, 0)
  return { bytes, items: bytes.subarray(start, bytes.length - tail.length) }
}

const NOTHING = new Uint8Array(0)

/** A JSON array's elements, serialized, without the brackets. */
function elements(values: readonly unknown[]): Uint8Array {
  return values.length === 0 ? NOTHING : encoder.encode(JSON.stringify(values)).subarray(1, -1)
}
