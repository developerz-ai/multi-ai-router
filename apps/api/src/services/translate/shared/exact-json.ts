/**
 * `JSON.parse` that keeps integers a JS number cannot hold.
 *
 * A tool call's arguments are the model's own values, and a 64-bit id written as a number is one a
 * client acts on: parsed and written back, `1234567890123456789` became `1234567890123456800`,
 * somebody else's id. Such an integer is kept as its source text, which `JSON.stringify` writes
 * back unchanged. Every other value parses as it always did.
 *
 * The check is one native scan for a 16-digit run, a small fraction of the parse beside it; the
 * second scan and the reviver run only for a text that has one where a number can stand.
 */

declare global {
  interface JSON {
    /** ES2026; not in TypeScript's lib yet. */
    rawJSON(text: string): object
  }
}

const LONG_DIGITS = /\d{16}/
/**
 * After a key, or in an array. A quote inside a string is escaped, so a log line quoted in a
 * transcript (`\"ts\": 1734898765123456789`) is not a key and does not cost the reviver. A key that
 * ends in an escaped backslash (`"a\\"`) looks the same but for the second one.
 */
const LONG_NUMBER = /(?:[^\\]"\s*:|\\\\"\s*:|[,[])\s*-?\d{16}/

export function parseExactJson(text: string): unknown {
  return LONG_DIGITS.test(text) && LONG_NUMBER.test(text)
    ? JSON.parse(text, keepUnsafeInteger)
    : JSON.parse(text)
}

function keepUnsafeInteger(
  _key: string,
  value: unknown,
  context?: { readonly source?: string },
): unknown {
  const source = context?.source
  return typeof value === "number" &&
    source !== undefined &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value) &&
    LONG_DIGITS.test(source)
    ? JSON.rawJSON(source)
    : value
}
