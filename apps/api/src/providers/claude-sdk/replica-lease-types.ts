import type { ReplicaLeaseToken } from "@multi-ai-router/db"

export interface ReplicaGenerationHandle extends ReplicaLeaseToken {
  readonly signal: AbortSignal
  valid(): boolean
  assert(): void
  remainingMs(): number
}
export interface ReplicaLeaseConfig {
  ttlMs: number
  heartbeatMs: number
  safetyMarginMs?: number
  batchSize: number
}
/**
 * Startup ownership state of one replica. `none` means there is no local config-dir account to
 * own (fresh install), so readiness never waits. `pending` withholds `/readyz`; `acquired` is a
 * latch: an outgoing incumbent stays ready through the handoff until shutdown.
 */
export type StartupOwnership = "none" | "pending" | "acquired"
export interface ReplicaAttachment {
  identity: string
  // Resolves only after external exclusive attachment and local guardian retirement.
  attach(token: ReplicaLeaseToken, previousIdentity: string | null): Promise<void>
  provisionNew?(token: ReplicaLeaseToken): Promise<void>
}
