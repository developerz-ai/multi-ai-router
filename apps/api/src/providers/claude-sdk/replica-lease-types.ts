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
  /** Takes whatever exclusion the storage needs before any lease row is touched. */
  prepare?(): Promise<void>
  // Resolves only after external exclusive attachment and local guardian retirement.
  attach(token: ReplicaLeaseToken, previousIdentity: string | null): Promise<void>
  provisionNew?(token: ReplicaLeaseToken): Promise<void>
}
/** One account row this process claimed, and where it is in its life. */
export interface ReplicaLeaseEntry {
  handle: ReplicaGenerationHandle
  abort: AbortController
  deadline: number
  ready: boolean
  draining: boolean
  quiesced: boolean
  finalizing: boolean
  /** Set once a handoff released the row: the successor's head start before we may claim it back. */
  standDownUntil: number
}
