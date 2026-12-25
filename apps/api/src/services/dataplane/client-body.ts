import { type Dialect, TranslationError } from "@multi-ai-router/core"
import { type ParsedIngressRequest, parseIngressRequest } from "../translate/parse-ingress"
import { parseExactJson } from "../translate/shared/exact-json"
import { isRecord } from "../translate/shared/is-record"

const NOT_JSON = "The request body must be JSON for a cross-dialect request"
const EMPTY = "The request body is empty: there is nothing to translate"

/**
 * The client's body as a cross-dialect request reads it: parsed on the first demand, once, and
 * checked against its dialect's schema once. Both depend on the body alone, so every candidate
 * shape converts from the same value.
 */
export interface ClientBody {
  /** @throws TranslationError (400) naming the malformed field, or saying the body is not JSON. */
  request(dialect: Dialect): ParsedIngressRequest
  /** @throws TranslationError (400) when the body is empty or not JSON. */
  json(): unknown
  /** A top-level field of an already parsed body; undefined before, so a reader never causes a parse. */
  field(name: string): unknown
}

export function createClientBody(bytes: Uint8Array): ClientBody {
  let source: unknown
  let parsed = false
  let ingress: ParsedIngressRequest | undefined

  const json = (): unknown => {
    if (parsed) return source
    parsed = true
    if (bytes.length === 0) throw new TranslationError(EMPTY)
    try {
      source = parseExactJson(new TextDecoder("utf-8").decode(bytes))
    } catch {
      throw new TranslationError(NOT_JSON)
    }
    return source
  }

  return {
    json,
    request(dialect) {
      if (ingress?.dialect === dialect) return ingress
      ingress = parseIngressRequest(dialect, json())
      return ingress
    },
    field: (name) => (isRecord(source) && Object.hasOwn(source, name) ? source[name] : undefined),
  }
}
