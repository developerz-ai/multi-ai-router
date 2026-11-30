import { routablePoolMembers } from "./account-groups"
import { isApiError } from "./api/errors"
import type { AccountView, ApiKeyView, PoolView } from "./api/types"

// The two destructive pool actions, said in the operator's terms. Pure: the lists the page
// already holds in, the confirm's sentences out. Removing a member is one server-side
// operation (`removePoolMember`), so nothing here rebuilds the membership set.

/**
 * Keys whose scope names this pool and can still authenticate. These are exactly the ones the
 * server refuses a delete on (`pool_in_use`); a revoked key reaches nothing, so it blocks nothing.
 */
export function liveKeysNaming(poolId: string, keys: readonly ApiKeyView[]): readonly ApiKeyView[] {
  return keys.filter(
    (key) => !key.revoked && key.scope.kind === "pools" && key.scope.poolIds.includes(poolId),
  )
}

/** `keys` is undefined while the keys list has not loaded: then the line says what it can. */
export function deletePoolConsequences(
  pool: PoolView,
  keys: readonly ApiKeyView[] | undefined,
): readonly string[] {
  const membership = `The ${pool.members.length} membership(s) in "${pool.name}" are removed. The accounts themselves are untouched.`
  if (keys === undefined) {
    return [
      membership,
      "The router refuses the delete while any key names this pool, and says which ones. Re-scope them first.",
    ]
  }
  const naming = liveKeysNaming(pool.id, keys)
  if (naming.length === 0) {
    return [membership, "No live key names this pool, so no key loses access."]
  }
  const names = naming.map((key) => `"${key.name}"`).join(", ")
  return [
    membership,
    `${naming.length} key(s) name this pool: ${names}. Each would lose these candidates, so the router refuses the delete until they are re-scoped or revoked.`,
  ]
}

/** The server refused an edit built from a pool another write has since changed (#580). */
export function isPoolRevisionConflict(error: unknown): boolean {
  return isApiError(error) && error.code === "pool_revision_conflict"
}

export function removalConsequences(
  pool: PoolView,
  accountId: string,
  accounts: readonly AccountView[],
): readonly string[] {
  const before = routablePoolMembers(pool, accounts)
  const remaining = pool.members.filter((member) => member.accountId !== accountId)
  const after = routablePoolMembers({ members: remaining }, accounts)
  const lines = [
    `"${pool.name}" goes from ${before} of ${pool.members.length} routable to ${after} of ${remaining.length} routable.`,
    "The account itself is untouched and stays in every other pool it belongs to.",
  ]
  if (pool.overflowAccountId === accountId) {
    lines.push("It is this pool's overflow, so the pool is left with no overflow account.")
  }
  if (after === 0) {
    lines.push("After this, nothing in this pool can serve: every key scoped only to it fails.")
  }
  return lines
}
