import type {
  AccountRepository,
  AccountRow,
  AdminMutationRepository,
  ApiKeyAccountRow,
  ApiKeyPoolRow,
  ApiKeyRepository,
  ApiKeyRow,
  AuditEventRow,
  AuditRepository,
  OauthStateRepository,
  OauthStateRow,
  PoolMemberRow,
  PoolRepository,
  PoolRow,
  RecoveryRow,
} from "@multi-ai-router/db"
import type { MemoryOperatorRecheck } from "./memory-account-lifecycle"

export type MemoryAccounts = Pick<
  AccountRepository,
  | "upsertQuotaWindow"
  | "upsertObservedQuotaWindow"
  | "upsertQuotaWindows"
  | "upsertObservedQuotaWindows"
  | "saveRefreshedCredential"
  | "reviveRefreshedCredential"
  | "spendAuthRefresh"
  | "releaseAuthRefresh"
  | "transitionObservedStatus"
  | "updateOperatorAccount"
  | "recoverObservedAuthentication"
  | "confirmAccountAuthorization"
  | "beginAccountAuthorization"
  | "cancelAccountAuthorization"
  | "commitAuthorization"
  | "create"
  | "list"
  | "listSummaries"
  | "readEligibleBackgroundAccount"
  | "findById"
  | "findByIds"
  | "update"
  | "editSupportedModels"
  | "updateStatusWhen"
  | "disable"
  | "delete"
> &
  MemoryOperatorRecheck

export type MemoryKeys = Pick<
  ApiKeyRepository,
  | "create"
  | "list"
  | "listSummaries"
  | "findUnrevokedWithTargetsByPrefix"
  | "findById"
  | "update"
  | "markRevoked"
  | "listPoolTargets"
  | "listAccountTargets"
  | "listTargetsForKeys"
  | "listKeysScopedToPool"
  | "lockKeysScopedToPool"
  | "listKeysScopedToAccount"
  | "replaceScopeTargets"
>

export interface MemoryStore {
  readonly mutations: AdminMutationRepository
  readonly accounts: MemoryAccounts
  readonly keys: MemoryKeys
  readonly pools: PoolRepository
  readonly oauthStates: OauthStateRepository
  readonly audit: Pick<AuditRepository, "append">
  /** The rows themselves, for assertions. */
  readonly rows: {
    readonly accounts: AccountRow[]
    readonly recoveries: Map<string, Pick<RecoveryRow, "generation" | "state">>
    readonly keys: ApiKeyRow[]
    readonly keyPools: ApiKeyPoolRow[]
    readonly keyAccounts: ApiKeyAccountRow[]
    readonly pools: PoolRow[]
    readonly poolMembers: PoolMemberRow[]
    readonly oauthStates: OauthStateRow[]
    readonly audit: AuditEventRow[]
  }
}
