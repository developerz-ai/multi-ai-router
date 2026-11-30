import type { PoolRow } from "@multi-ai-router/db"
import { type AdminResult, conflict } from "../admin/result"

/**
 * A pool's revision is its `updated_at`, which every pool write advances by at least a
 * millisecond (`poolRepository.nextRevision`). Opaque to callers: they send back what they read.
 */
export function revisionOf(pool: Pick<PoolRow, "updatedAt">): string {
  return pool.updatedAt.toISOString()
}

/**
 * A `PATCH` built from a snapshot another write has since moved. Applying it would restore what
 * that write removed or drop what it added (multi-ai-router#580), so nothing is written and the
 * caller reloads.
 */
export function revisionConflict(name: string): AdminResult<never> {
  return conflict(
    `pool "${name}" changed after this edit was loaded. Reload it and apply the edit again.`,
    "pool_revision_conflict",
  )
}
