import type { ApiKeyView } from "./api/types"

export type KeyState = "active" | "expired" | "revoked"

/** The groups the keys screen renders, in order. */
export const KEY_STATES: readonly KeyState[] = ["active", "expired", "revoked"]

/** How far ahead an expiry turns amber: a month is one release cycle plus slack to hand out a successor. */
export const EXPIRY_WARNING_DAYS = 30

const DAY_MS = 86_400_000

type KeyLifecycle = Pick<ApiKeyView, "revoked" | "expiresAt">

/** What the router does with this key now: an expired one is refused exactly like a revoked one. */
export function keyState(key: KeyLifecycle, nowMs: number): KeyState {
  if (key.revoked) return "revoked"
  return key.expiresAt !== null && Date.parse(key.expiresAt) <= nowMs ? "expired" : "active"
}

/**
 * An active key whose expiry falls within the warning window, boundary inclusive. An expired or
 * revoked key is not "soon": its state pill already says the stronger thing.
 */
export function expiresSoon(key: KeyLifecycle, nowMs: number): boolean {
  if (key.expiresAt === null || keyState(key, nowMs) !== "active") return false
  return Date.parse(key.expiresAt) - nowMs <= EXPIRY_WARNING_DAYS * DAY_MS
}

/** The keys split by state, each keeping the list's own order. */
export function groupKeysByState<T extends KeyLifecycle>(
  keys: readonly T[],
  nowMs: number,
): Readonly<Record<KeyState, readonly T[]>> {
  const groups: Record<KeyState, T[]> = { active: [], expired: [], revoked: [] }
  for (const key of keys) groups[keyState(key, nowMs)].push(key)
  return groups
}
