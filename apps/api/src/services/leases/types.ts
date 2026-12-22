import type { VendAccountState } from "@multi-ai-router/core"
import type {
  AccountBalanceRepository,
  KeyLeaseRepository,
  PoolRepository,
  VendAccountRepository,
} from "@multi-ai-router/db"
import type { VendConfig } from "../../config/vend"
import type { Logger } from "../../logging/logger"
import type { AuditSink } from "../admin/audit"
import type { CredentialCipher } from "../crypto/cipher"
import type { RotationCounters } from "../dataplane/rotation"
import type { VendCooling } from "./cooling"
import type { VendTransitions } from "./transitions"

/** Everything the lease service touches. Repositories own SQL; the clock is injected. */
export interface LeaseServiceDeps {
  readonly leases: KeyLeaseRepository
  readonly vendAccounts: VendAccountRepository
  readonly pools: Pick<PoolRepository, "findById" | "findByName">
  readonly balances: Pick<AccountBalanceRepository, "listForAccounts">
  readonly cipher: Pick<CredentialCipher, "decrypt">
  /** Read when issuing, which waits on no transition. */
  readonly cooling: Pick<VendCooling, "until">
  readonly transitions: Pick<VendTransitions, "applyReport">
  /** Per-pool round-robin counters, this service's own (never the inference ones). */
  readonly rotation: RotationCounters
  readonly audit: AuditSink
  readonly logger: Logger
  readonly now: () => Date
  readonly config: Pick<
    VendConfig,
    | "leaseDefaultTtlSeconds"
    | "leaseMaxTtlSeconds"
    | "rateLimitCooldownSeconds"
    | "leaseRetentionDays"
  >
}

/**
 * The `POST /v1/leases` 201 body — the **only** place a vended key is ever rendered (owner ruling
 * 2026-12-06, amending non-negotiable 3). Built, returned, never logged.
 */
export interface LeaseGrant {
  readonly leaseId: string
  readonly pool: string
  readonly accountId: string
  readonly accountLabel: string
  readonly service: string
  readonly baseUrl: string
  readonly credential: string
  readonly authHeader: string
  readonly authScheme: "raw" | "bearer"
  readonly issuedAt: string
  readonly expiresAt: string
}

export interface VendAccountStatus {
  readonly accountId: string
  readonly label: string
  readonly state: VendAccountState
  readonly resetAt?: string
  readonly activeLeases: number
  /** The last balance read off the platform, in its own unit. Absent: never read, or no profile. */
  readonly balance?: number
}

export interface PoolVendStatus {
  readonly pool: string
  readonly accounts: readonly VendAccountStatus[]
  readonly ready: number
}

export interface ReportOutcome {
  readonly leaseId: string
  readonly accountId: string
  readonly label: string
  readonly state: VendAccountState
  readonly resetAt?: string
}

/** One lease as the console lists it. No credential: the table holds none. */
export interface LeaseView {
  readonly id: string
  readonly accountId: string
  readonly accountLabel: string
  readonly routerKeyName: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly releasedAt: string | null
  readonly reportedState: string | null
  readonly reportedAt: string | null
  readonly detail: string | null
  readonly active: boolean
}
