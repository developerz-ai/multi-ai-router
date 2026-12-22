import { PoolNotFoundError, ScopeViolationError } from "@multi-ai-router/core"
import type { PoolRow } from "@multi-ai-router/db"
import { z } from "zod"
import { noNul } from "../admin/parse"
import type { VerifiedKey } from "../dataplane"
import type { LeaseServiceDeps } from "./types"

/**
 * Which pool a vending call names, and whether the presenting key may touch it. Only a key scoped
 * to `pools` **that contains this pool** may lease, read status or subscribe: `all` and `accounts`
 * scopes reach inference accounts, never a raw key (owner ruling 2026-12-06). Checked as an
 * intersection, never widened.
 */

const isUuid = (value: string): boolean => z.uuid().safeParse(value).success

/** A pool by id (when the reference is one) or by name. No pool's name holds a NUL. */
export async function findPool(
  deps: Pick<LeaseServiceDeps, "pools">,
  reference: string,
): Promise<PoolRow> {
  const byId = isUuid(reference) ? await deps.pools.findById(reference) : undefined
  const pool = byId ?? (noNul(reference) ? await deps.pools.findByName(reference) : undefined)
  if (pool === undefined) throw new PoolNotFoundError(`no pool named "${reference}"`)
  return pool
}

/** Whether the key's scope names this pool. */
export function holdsPool({ scope }: Pick<VerifiedKey, "scope">, poolId: string): boolean {
  return scope.kind === "pools" && scope.poolIds.includes(poolId)
}

/** The pool, once the key is known to hold it in its scope. */
export async function scopedPool(
  deps: Pick<LeaseServiceDeps, "pools">,
  key: VerifiedKey,
  reference: string,
): Promise<PoolRow> {
  // Before any lookup, so a key that may never vend learns nothing about which pools exist.
  if (key.scope.kind !== "pools")
    throw new ScopeViolationError(
      `router key "${key.name}" is scoped to ${key.scope.kind}; only a key scoped to pools may lease vended keys`,
    )
  const pool = await findPool(deps, reference)
  if (!holdsPool(key, pool.id))
    throw new ScopeViolationError(`router key "${key.name}" is not scoped to pool "${pool.name}"`)
  return pool
}
