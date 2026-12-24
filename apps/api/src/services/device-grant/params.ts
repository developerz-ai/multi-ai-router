import { readBoundedText } from "../admin/bounded-json"

/**
 * An OAuth request's parameters: form-encoded as RFC 6749 has them, or a JSON object, which is what
 * every other route here takes. Returns what the schema is to judge; `null` is a body no schema
 * accepts. A parameter sent without a value counts as omitted (§3.1); one sent twice is refused.
 */
export async function readOAuthParams(
  request: Request,
  options: { readonly maximumBytes: number },
): Promise<unknown> {
  const text = (await readBoundedText(request, options)) ?? ""
  if (request.headers.get("content-type")?.includes("json") === true) return parseJson(text)
  const entries = [...new URLSearchParams(text)].filter(([, value]) => value !== "")
  const params = Object.fromEntries(entries)
  return Object.keys(params).length === entries.length ? params : null
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
