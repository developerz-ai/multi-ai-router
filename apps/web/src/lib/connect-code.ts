/** Eight consonants (RFC 8628 § 6.1's alphabet): no vowel, so no word, and no digit to misread. */
const LETTERS = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/

/**
 * The code a terminal shows, in the one spelling the router prints (`WDJB-MJHT`), from whatever a
 * person typed: any case, the dash optional. Null for anything the router cannot have given.
 */
export function readConnectCode(value: string | string[] | undefined): string | null {
  if (typeof value !== "string") return null
  const letters = value.replace(/[\s\p{Dash}]/gu, "").toUpperCase()
  return LETTERS.test(letters) ? `${letters.slice(0, 4)}-${letters.slice(4)}` : null
}
