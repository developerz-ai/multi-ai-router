import type { KeyScope } from "@multi-ai-router/core"
import type { ApiKeyRow } from "@multi-ai-router/db"
import type { KeyScopeSnapshot } from "../../routing"

/**
 * A key's stored scope, turned into the snapshot routing selection reads.
 *
 * Scope is enforced as an **intersection** — `candidates = pool_members ∩ key_scope` — and is
 * never widened by a policy, a failover step, or an "everything else is down" condition
 * (docs/idea/04-api-keys-and-access.md#how-scope-is-enforced). This module only shapes the input;
 * `services/routing/scope.ts` does the intersecting.
 *
 * The targets come from `api_key_pools` and `api_key_accounts`, whose SQL `packages/db` owns. The
 * loader runs on a cache **miss** only, so the hot path never sees it.
 */

export interface KeyScopeTargets {
  readonly poolIds: readonly string[]
  readonly accountIds: readonly string[]
}

/**
 * A key that claims a limited scope but has no targets gets an **empty** one, never `all`: widening
 * a scope because its targets are missing is the silent widening the spec forbids.
 */
export function keyScopeSnapshot(scope: KeyScope, targets: KeyScopeTargets): KeyScopeSnapshot {
  if (scope === "pools") return { kind: "pools", poolIds: [...targets.poolIds] }
  if (scope === "accounts") return { kind: "accounts", accountIds: [...targets.accountIds] }
  return { kind: "all" }
}

/** One row the prefix index returned, with its scope already resolved. */
export interface KeyCandidate {
  readonly row: ApiKeyRow
  readonly scope: KeyScopeSnapshot
}

/** Every usable row sharing a display prefix, each with its scope. Runs on a cache miss only. */
export type KeyCandidateLoader = (prefix: string, now: Date) => Promise<readonly KeyCandidate[]>

/**
 * The loader: one statement returns the candidate rows *and* their scope targets, so a
 * scoped key's miss is one indexed query instead of three (`findUsableWithTargetsByPrefix`).
 */
export function repositoryCandidateLoader(source: {
  findUsableWithTargetsByPrefix(
    prefix: string,
    now: Date,
  ): Promise<
    readonly {
      readonly key: ApiKeyRow
      readonly poolIds: readonly string[]
      readonly accountIds: readonly string[]
    }[]
  >
}): KeyCandidateLoader {
  return async (prefix, now) =>
    (await source.findUsableWithTargetsByPrefix(prefix, now)).map(
      ({ key, poolIds, accountIds }) => ({
        row: key,
        scope: keyScopeSnapshot(key.scope, { poolIds, accountIds }),
      }),
    )
}
