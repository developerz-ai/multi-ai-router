/**
 * `JSON.parse` that keeps integers a JS number cannot hold.
 *
 * A tool call's arguments are the model's own values, and a 64-bit id written as a number is one a
 * client acts on: parsed and written back, `1234567890123456789` became `1234567890123456800`,
 * somebody else's id. Such an integer is kept as its source text, which `JSON.stringify` writes
 * back unchanged. Every other value parses as it always did.
 *
 * The check is one native scan for 16 digits in a row, a decimal point among them or not
 * (`9.007199254740993e15` is an integer too). The second scan runs only for a text that has them, and
 * the reviver only when they stand where a number can.
 */

declare global {
  interface JSON {
    /** ES2026; not in TypeScript's lib yet. */
    rawJSON(text: string): object
  }
}

/** Of one length and digits at both ends, so the engine can skip ahead and `......` is no match. */
const LONG_DIGITS = /\d[\d.]{14}\d/
/**
 * After a key, or in an array. A quote inside a string is escaped, so a log line quoted in a
 * transcript (`\"ts\": 1734898765123456789`) is not a key and does not cost the reviver. A key that
 * ends in an escaped backslash (`"a\\"`) looks the same but for the second one. A number with fewer
 * than 16 digits before its point is an integer that large only with a positive exponent.
 */
const LONG_NUMBER = /(?:[^\\]"\s*:|\\\\"\s*:|[,[])\s*-?(?:\d{16}|\d+\.\d+[eE][+\d])/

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
