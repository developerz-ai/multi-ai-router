/** Decimal text, exponent included. `Number` alone also reads `0x10`, `0b1` and `Infinity`. */
const DECIMAL = /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i

/**
 * The number in a box, whether the browser vouched for the text (`type="number"`) or not.
 *
 * `Number`, never `Number.parseInt`: a number box accepts `1e3`, and `parseInt` reads that as `1`
 * — a ceiling of a thousand saved as one. Empty or unreadable is `null`; the caller decides what
 * an empty box means.
 */
export function readNumberInput(raw: string): number | null {
  const text = raw.trim()
  if (!DECIMAL.test(text)) return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}
