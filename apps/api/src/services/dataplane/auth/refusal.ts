import { KeyRevokedError, type RefusedKey } from "@multi-ai-router/core"
import type { VerifiedKey } from "./verifier"

/** One refused key: what its holder is told, and what the operator's log line says beside it. */
export interface Refusal {
  readonly why: string
  readonly key: RefusedKey
}

export const UNKNOWN_KEY = "The presented router API key is unknown, revoked, or expired"

/** An unknown prefix, a revoked key and a mismatching value are deliberately the same answer. */
export function unknownKey(prefix: string): Refusal {
  return { why: UNKNOWN_KEY, key: { prefix } }
}

/**
 * For whoever presented the exact value: a key that worked yesterday is not an unknown one. The value
 * matched this row, so the log line may name it.
 */
export function expiredKey({ id, name, prefix }: VerifiedKey, on: Date): Refusal {
  const day = on.toISOString().slice(0, 10)
  return {
    why: `This router API key expired on ${day}: log in again, or ask the operator for a new one`,
    key: { id, name, prefix },
  }
}

export function refusalError({ why, key }: Refusal): KeyRevokedError {
  return new KeyRevokedError(why, { key })
}
