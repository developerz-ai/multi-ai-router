/**
 * The one accepted shape for an instant that arrives in a URL or query string — the usage read's
 * custom `from`/`to`, for example. The API's window schema and the console's URL parser both gate
 * on it: a range the page accepts never reaches the API as a `400`, and a range the API would
 * refuse falls back in the page instead. One definition, two gatekeepers — a hand-edited link like
 * `?from=2026/10/01` parses fine under `Date.parse` but is not this shape.
 *
 * The pattern is the one `isoDatetimeSchema` compiles to, spelled out because the console does not
 * ship Zod. A test holds the two equal.
 */
export const ISO_DATETIME_PATTERN =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z))$/

export function isIsoDateTime(value: string): boolean {
  return ISO_DATETIME_PATTERN.test(value)
}
