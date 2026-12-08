import { createHash } from "node:crypto"
import type { SlotCanonicalizer } from "./response-salvage-canonical"
import { responseObject } from "./response-usage"

/**
 * The salvage scanner's slot tables, the byte constants its lexer reads, and its final rebuild step,
 * kept apart from the byte-level state machine in `response-salvage.ts`.
 */

export interface Capture {
  readonly path: string
  readonly depth: number
  readonly kind: "string" | "container" | "primitive"
  /** A key spelled in escapes: the capture gives way at a full budget instead of failing the frame. */
  readonly escaped: boolean
  /** A literal capture may take the room this capture holds; it gives way before that evidence. */
  readonly evictable: boolean
  /** The canonical form of the captured value, written as its bytes arrive. */
  readonly canonical: SlotCanonicalizer
  bytes: number[]
  dropped: boolean
}

// Shallow members kept verbatim, by parent key (root = ""). Everything else is skipped unread.
const SLOTS: Readonly<Record<string, readonly string[]>> = {
  "": ["type", "usage", "status", "incomplete_details", "error", "code"],
  // MiniMax carries its failures on a 200 in `base_resp`; only the number classifies, so the
  // free-text `status_msg` beside it is never kept. Kept unless it is over its ceiling, the budget is
  // full (`SLOT_MAX_BYTES`), it is malformed, or the frame trips the structural check; losing it reads
  // as before the slot existed.
  base_resp: ["status_code"],
  message: ["usage"],
  response: ["usage", "status", "incomplete_details", "error"],
}
/**
 * Error evidence a driver hook classifies from (`code`, the nested `error`; a root `message` is
 * Anthropic's message object, so it is not a slot). Kept when it is small,
 * and dropped — never failing the salvage — when it is not: a lost code reads as an unclassified
 * failure, while a failed salvage would lose the failure itself.
 */
export const OPTIONAL: ReadonlySet<string> = new Set(["error", "code", "response.error"])
/**
 * Slots with their own ceiling: dropped past it, or when the budget is full (without evicting
 * anything else), released before a required member would fail the salvage, and lent to error
 * evidence that needs the room (given back if that evidence drops anyway). Losing one reads as
 * before the slot existed; it never fails the salvage. A MiniMax status
 * code is a small integer; anything longer cannot classify anyway.
 */
export const SLOT_MAX_BYTES: ReadonlyMap<string, number> = new Map([["base_resp.status_code", 32]])
/**
 * Every slot member by the root key that parents it, so a repeated parent releases the members
 * captured under the copy it replaces: `JSON.parse` reads the last copy only, and a member left
 * behind would be merged into it.
 */
export const PARENT_CHILDREN: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(SLOTS)
    .filter(([parent]) => parent !== "")
    .map(([parent, slots]) => [parent, slots.map((slot) => `${parent}.${slot}`)] as const),
)
export const KEY_MAX_BYTES = 32
export const QUOTE = 34
export const BACKSLASH = 92
export const OPEN_OBJECT = 123
export const CLOSE_OBJECT = 125
export const OPEN_ARRAY = 91
export const CLOSE_ARRAY = 93
export const COLON = 58
export const COMMA = 44

/** The bytes between tokens: space, tab, line feed, carriage return. */
export function isWhitespace(byte: number): boolean {
  return byte === 32 || byte === 9 || byte === 10 || byte === 13
}

/** Normalize equivalent JSON encodings without recursive serialization of nested values. */
export function compactSlotEncoding(bytes: readonly number[]): number[] {
  type Task = { value: unknown } | { text: string }
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)),
  )
  const pending: Task[] = [{ value }]
  const parts: string[] = []
  while (pending.length > 0) {
    const task = pending.pop()
    if (task === undefined) break
    if ("text" in task) {
      parts.push(task.text)
      continue
    }
    const item = task.value
    if (item !== null && typeof item === "object") {
      const array = Array.isArray(item)
      const entries = Object.entries(item)
      parts.push(array ? "[" : "{")
      pending.push({ text: array ? "]" : "}" })
      for (let at = entries.length - 1; at >= 0; at--) {
        const entry = entries[at]
        if (entry === undefined) continue
        if (at < entries.length - 1) pending.push({ text: "," })
        pending.push({ value: entry[1] })
        if (!array) pending.push({ text: `${JSON.stringify(entry[0])}:` })
      }
    } else if (typeof item === "number") {
      // JSON.stringify expands short exponent literals and substitutes null for infinities.
      const plain = String(item)
      const exponent = Number.isFinite(item)
        ? item.toExponential().replace("e+", "e")
        : item < 0
          ? "-1e999"
          : "1e999"
      parts.push(Number.isFinite(item) && plain.length <= exponent.length ? plain : exponent)
    } else parts.push(JSON.stringify(item))
  }
  const compact = [...new TextEncoder().encode(parts.join(""))]
  return compact.length <= bytes.length ? compact : [...bytes]
}

/** Fixed-size comparison metadata; never retain a historical capture or its parsed value. */
export function semanticFingerprint(bytes: readonly number[], decoder: TextDecoder): string | null {
  try {
    const value: unknown = JSON.parse(decoder.decode(Uint8Array.from(bytes)))
    const hash = createHash("sha256")
    // Iterative traversal avoids a call-stack limit on deeply nested, but bounded, captures.
    const pending: unknown[] = [value]
    while (pending.length > 0) {
      const item = pending.pop()
      if (Array.isArray(item)) {
        hash.update(`array:${item.length}:`)
        for (let at = item.length - 1; at >= 0; at--) pending.push(item[at])
      } else if (item !== null && typeof item === "object") {
        const object = item as Record<string, unknown>
        const keys = Object.keys(object).sort()
        hash.update(`object:${keys.length}:`)
        for (let at = keys.length - 1; at >= 0; at--) {
          const key = keys[at]
          if (key !== undefined) pending.push(object[key], key)
        }
      } else
        hash.update(
          `${typeof item}:${typeof item === "number" ? String(item) : JSON.stringify(item)};`,
        )
    }
    return hash.digest("hex")
  } catch {
    return null
  }
}

/** A parent key's slot list; own keys only, so a key named `constructor` is no slot at all. */
export function slotKeys(parent: string): readonly string[] {
  return Object.hasOwn(SLOTS, parent) ? (SLOTS[parent] ?? []) : []
}

/**
 * The slot path the scanner is at — `key` at depth 1, `parent.key` at depth 2 — when it is about to
 * read a value under a key the slot tables name, or null.
 */
export function slotPath(
  depth: number,
  objects: readonly boolean[],
  expectKey: readonly boolean[],
  keys: readonly (string | null)[],
): string | null {
  if (depth === 1 && objects[1] && !expectKey[1]) {
    const key = keys[1]
    return key != null && slotKeys("").includes(key) ? key : null
  }
  if (depth !== 2 || !objects[2] || expectKey[2]) return null
  const parent = keys[1]
  const key = keys[2]
  if (parent == null || key == null) return null
  return slotKeys(parent).includes(key) ? `${parent}.${key}` : null
}

const HEX_ESCAPE = /^[0-9a-fA-F]{4}$/

/**
 * The name a JSON member has, decoded from the raw bytes of its key: `\"`, `\\`, `\/`, `\b`, `\f`,
 * `\n`, `\r`, `\t` and `\uXXXX`. A key that is not pure ASCII, an invalid escape, or a raw key over
 * `KEY_MAX_BYTES` is no slot at all: every slot name is ASCII, so such a key could never be one.
 */
export function decodeSlotKey(raw: readonly number[]): string | null {
  if (raw.length > KEY_MAX_BYTES) return null
  let key = ""
  for (let at = 0; at < raw.length; at++) {
    const byte = raw[at]
    if (byte === undefined) return null
    if (byte !== BACKSLASH) {
      if (byte > 0x7f) return null
      key += String.fromCharCode(byte)
      continue
    }
    const escapeByte = raw[at + 1]
    at++
    switch (escapeByte) {
      case QUOTE:
        key += '"'
        break
      case BACKSLASH:
        key += "\\"
        break
      case 47: // "/"
        key += "/"
        break
      case 98: // "b"
        key += "\b"
        break
      case 102: // "f"
        key += "\f"
        break
      case 110: // "n"
        key += "\n"
        break
      case 114: // "r"
        key += "\r"
        break
      case 116: // "t"
        key += "\t"
        break
      case 117: {
        // "u": the four hex digits of the code point that follows.
        const hex = String.fromCharCode(...raw.slice(at + 1, at + 5))
        if (!HEX_ESCAPE.test(hex)) return null
        at += 4
        const code = Number.parseInt(hex, 16)
        if (code > 0x7f) return null
        key += String.fromCharCode(code)
        break
      }
      default:
        return null
    }
  }
  return key
}

/** The members that state usage: each is what the upstream counted once its value closed. */
export const USAGE_SLOTS: readonly string[] = ["usage", "message.usage", "response.usage"]

/**
 * The usage a refused frame had already stated whole (prod v2.83.1: 7.4% of one Codex account's
 * successes lost it), with the root `type` the reader keys on. Each slot parses on its own: a bad
 * `type` falls back to the SSE event name (#632). Null when none parsed. Usage alone is trusted.
 */
export function rebuildUsage(
  captured: ReadonlyMap<string, readonly number[]>,
  decoder: TextDecoder,
): Record<string, unknown> | null {
  const slot = (path: string) => {
    const bytes = captured.get(path)
    return bytes === undefined ? null : rebuildSalvage(new Map([[path, bytes]]), false, decoder)
  }
  let rebuilt: Record<string, unknown> | null = null
  for (const one of USAGE_SLOTS.map(slot))
    if (one !== null) rebuilt = { ...(rebuilt ?? {}), ...one }
  const type = slot("type")?.type
  if (rebuilt !== null && typeof type === "string") rebuilt.type = type
  return rebuilt
}

/**
 * The rebuilt shallow payload from the captured slots, or null when a required or optional member
 * does not parse. A malformed ceiling slot is lost as if it never existed. `sawRootErrorObject`
 * says the latest root `error` was an object: `{}` stands in for one that could not be kept, so the frame
 * still reads as a failure and never as a success. A kept root `error` value — of any shape — is
 * left alone.
 */
export function rebuildSalvage(
  captured: ReadonlyMap<string, readonly number[]>,
  sawRootErrorObject: boolean,
  decoder: TextDecoder,
): Record<string, unknown> | null {
  const parts: Record<string, unknown> = {}
  try {
    for (const [path, bytes] of captured) {
      let value: unknown
      try {
        value = JSON.parse(decoder.decode(Uint8Array.from(bytes)))
      } catch (error) {
        // A malformed ceiling slot is lost as if it never existed; anything else fails as before.
        if (SLOT_MAX_BYTES.has(path)) continue
        throw error
      }
      const [first, second] = path.split(".")
      if (first === undefined) continue
      if (second === undefined) parts[first] = value
      else {
        const parent = responseObject(parts[first]) ?? {}
        parent[second] = value
        parts[first] = parent
      }
    }
  } catch {
    return null
  }
  // The placeholder stands in only for a root error that could not be kept: a kept value — object,
  // string, null, number — is left as it is.
  if (sawRootErrorObject && parts.error === undefined) parts.error = {}
  return parts
}
