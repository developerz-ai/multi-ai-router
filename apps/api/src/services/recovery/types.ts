import type {
  AccountObservation,
  AccountRow,
  RecoveryRepository,
  RecoveryRow,
} from "@multi-ai-router/db"

export type { RecoveryRepository, RecoveryRow }
export interface AutomaticRecoveryRequest {
  accountId: string
  expected: AccountObservation
  expectedRecoveryRevision: number | null
  reason: "authentication-recovered" | "cooldown-expired" | "quota-stale"
}
export interface RecoveryOutcome {
  accountId: string
  generation: string
  permitId: string
  ownershipEpoch: number
  expected: AccountObservation
  /**
   * Two are stored `uncertain`, with the next generation open at once. `abandoned`: the client left
   * before any model output (`abandoned.ts` spaces a run of them). `yielded`: the router's own probe
   * gave the permit back, to a waiting client or to a model it has not asked yet.
   */
  state: "succeeded" | "failed" | "uncertain" | "abandoned" | "yielded"
}
export interface RecoveryCapability {
  readonly revision: number
  readonly accountId: string
  readonly generation: string
  readonly permitId: string
  readonly ownerBootId: string
  readonly ownershipEpoch: number
  readonly expected: AccountObservation
  readonly quotaRevisions: Readonly<Record<string, number>>
}
export interface RecoveryCoordinatorConfig {
  readonly intervalMs: number
  readonly batchSize: number
  readonly demandCapacity: number
  readonly demandTtlMs: number
  readonly outcomeCapacity: number
  readonly preparationLeaseMs: number
  readonly maximumOutcomeMs: number
  readonly cooldownMs: number
  readonly quotaSpentThreshold: number
  readonly shutdownDrainMs: number
  /**
   * How often the expired-permit sweep reads Postgres (`RECOVERY_EXPIRY_SWEEP_INTERVAL_MS`).
   * Absent: a tenth of `maximumOutcomeMs`, never faster than `intervalMs`.
   */
  readonly expirySweepIntervalMs?: number
  /** Ticks a queued write may fail before it is dropped (`RECOVERY_ENTRY_MAX_ATTEMPTS`). Default 5. */
  readonly entryMaxAttempts?: number
}
export interface RecoveryCoordinatorDeps {
  readonly repository: RecoveryRepository
  /** One batched read per tick phase (`expose.ts` `readAccounts`). */
  readonly accounts: { findByIds(ids: readonly string[]): Promise<AccountRow[]> }
  readonly config: RecoveryCoordinatorConfig
  readonly now: () => Date
  readonly schedule: (work: () => void, delayMs: number) => () => void
  readonly refreshCatalogAfterMutation: () => Promise<void>
  /** Must refuse reinstalling a consumed capability; synchronous and idempotent. */
  readonly install: (capability: RecoveryCapability) => boolean
  readonly retire: (accountId: string, generation: string) => void
  /**
   * Each tick while issuing: request the recoveries no client is waiting on (a failed or uncertain
   * attempt past `nextAllowedAt`) through the same automatic-request queue. Must not throw.
   */
  readonly reopen: () => Promise<void>
  readonly warn: (message: string, error?: unknown) => void
}
export interface RecoveryCoordinator {
  readonly bootId: string
  requestAutomatic(request: AutomaticRecoveryRequest): boolean
  forget(accountId: string): void
  demand(accountId: string): void
  /** False leaves caller's consumed local permit gated; never means retry a provider call. */
  recordOutcome(outcome: RecoveryOutcome): boolean
  /** Shutdown began: no new permit from here on; issued permits and outcomes keep flowing. */
  closeIssuance(): void
  /** False once stopped or once issuance closed; true again only after `start`. */
  issuing(): boolean
  tick(): Promise<void>
  start(): void
  stop(): Promise<void>
}
