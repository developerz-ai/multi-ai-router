import type { KeyMutationKind } from "../keys"

/**
 * Keeps the request path's warm state honest after an admin write.
 *
 * The data plane reads two in-memory caches — the routing catalog and the
 * verified-key cache — because CLAUDE.md non-negotiable 8 forbids a query on the
 * critical path. That is a correctness debt at every write: an account disabled
 * in the console still routes, and a revoked key still authenticates, until the
 * cache expires.
 *
 * Committed-mutation callbacks pay it at the moment of the write. Account, pool and key services
 * await them right after the commit and before audit or response mapping, so a committed change
 * cannot remain locally cached if subsequent work fails, and a rejected write, which changed
 * nothing, buys no query.
 *
 * Awaiting is what makes the console read-after-write consistent, and it is affordable precisely
 * because this is the admin plane: no latency budget applies here, and the alternative — returning
 * 201 for an account the very next request cannot route to — is the kind of bug an operator debugs
 * for an hour.
 */

export interface CoherenceHooks {
  /** Re-reads the warm routing catalog. */
  readonly refreshCatalog: () => Promise<void>
  /** Drops one key from the verification cache. */
  readonly invalidateKey: (keyId: string) => void
  /** Drops authorization and rate-limit state after revocation or deletion. */
  readonly forgetKey: (keyId: string) => void
}

/** Runs immediately after a committed key mutation, before response mapping or other work. */
export function keyMutationCommitted(
  hooks: Pick<CoherenceHooks, "invalidateKey" | "forgetKey">,
  keyId: string,
  kind: KeyMutationKind,
): void {
  if (kind === "update") hooks.invalidateKey(keyId)
  else if (kind === "revoke" || kind === "remove") hooks.forgetKey(keyId)
}
