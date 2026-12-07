import type {
  AccountBilling,
  AccountStatus,
  Dialect,
  ProviderId,
  QuotaWindowKind,
} from "@multi-ai-router/core"
import { request } from "./client"
import type { AccountView, DeletedView } from "./types"
import type { VendProfile } from "./vend"

// `/api/admin/accounts`. Request shapes mirror `services/accounts/schemas.ts`.
//
// Two asymmetries worth stating, because they are contract and not oversight:
//
// - `credential` goes **up** and never comes back. There is no field on
//   `AccountView` that could carry it, masked or otherwise.
// - On the update body, `null` means *clear this* and an absent key means
//   *leave it alone*. `credential` is the exception — it may be rotated but
//   never cleared, so it is `string | undefined` and never nullable.
//
// `configDir` is on neither body. A Claude subscription's `CLAUDE_CONFIG_DIR` is
// named by the router after the account id and provisioned on create; both
// bodies are strict, so sending one is a 400 rather than a value ignored.

export interface AccountListFilter {
  readonly status?: AccountStatus
  readonly provider?: ProviderId
}

export interface CreateAccountInput {
  readonly label: string
  readonly provider: ProviderId
  readonly credential?: string
  readonly baseUrl?: string
  readonly dialect?: Dialect
  readonly modelAliases?: Readonly<Record<string, string>>
  readonly supportedModels?: readonly string[]
  readonly weight?: number
  readonly priority?: number
  /**
   * A flat-fee plan bought under a metered provider's endpoint — the one cost fact the router
   * cannot read off the wire. Absent takes the provider's own default.
   */
  readonly billing?: AccountBilling
  /**
   * The operator's own estimate of each window's token allowance — what the measured quota bar
   * is a fraction of. Not a provider fact; nothing in routing reads it.
   */
  readonly windowTokenLimits?: Readonly<Partial<Record<QuotaWindowKind, number>>>
  /** `generic-key` only: how an app presents the leased key and where its balance is read. */
  readonly vendProfile?: VendProfile
}

/** Only `active` and `disabled` are operator-settable — the rest are observations. */
export type OperatorStatus = "active" | "disabled"

export interface UpdateAccountInput {
  readonly label?: string
  readonly credential?: string
  readonly baseUrl?: string | null
  readonly dialect?: Dialect | null
  readonly modelAliases?: Readonly<Record<string, string>> | null
  /**
   * A replace of the list. `null` (or `[]`) drops the declaration, returning the account to
   * "accepts any model". Every id it drops must be named in `supportedModelsRemoving`, or the API
   * refuses it with `409 supported_models_removal_unacknowledged`.
   */
  readonly supportedModels?: readonly string[] | null
  readonly supportedModelsRemoving?: readonly string[]
  /** `null` clears every configured ceiling, which removes the bars rather than zeroing them. */
  readonly windowTokenLimits?: Readonly<Partial<Record<QuotaWindowKind, number>>> | null
  /** OpenRouter's `provider` object, validated by the API. `null` clears it. */
  readonly providerPreferences?: Readonly<Record<string, unknown>> | null
  /** The hourly catalog sweep's add-only extension of `supportedModels`. */
  readonly autoAddModels?: boolean
  readonly weight?: number
  readonly priority?: number
  /** Not nullable: every account is billed one of the two ways, so there is nothing to clear. */
  readonly billing?: AccountBilling
  readonly status?: OperatorStatus
  /** `generic-key` only. A replace of the whole profile, like the create body's. */
  readonly vendProfile?: VendProfile
}

/** Durable recovery request progress; acceptance is not an upstream health verdict. */
export interface AccountRecoveryView {
  readonly generation: string
  readonly state: "pending" | "issued" | "succeeded" | "failed" | "uncertain" | "cancelled"
  readonly nextAllowedAt: string
  readonly outcomeAt: string | null
}
export interface RecheckResult {
  readonly accountId: string
  readonly lastCheckedAt: string | null
  readonly nextAllowedAt: string
  readonly checkInProgress?: boolean
  readonly rechecked: boolean
  readonly recovery?: AccountRecoveryView
}

/**
 * What "Test now" answers — a different question than a re-check, and a different shape.
 *
 * `tested: false` is the same kind of success `rechecked: false` is: the server-side cooldown
 * declined the press. When `tested` is true, `outcome` is the one real completion's verdict —
 * never invented, never a guess about whether the account "should" work.
 */
export interface TestNowResult {
  readonly accountId: string
  readonly lastCheckedAt: string
  readonly nextAllowedAt: string
  readonly tested: boolean
  readonly outcome?: "ok" | "failed"
  /** Safe to render as-is — the server never sends raw upstream or credential text here. */
  readonly message?: string
  readonly latencyMs?: number
}

export interface TestAccountInput {
  readonly id: string
  /** The router has no model catalog for an upstream, so the operator names one, as a client would. */
  readonly model: string
  /**
   * Required for a Claude subscription account — it spawns a real `claude` subprocess and bills a
   * turn — and ignored everywhere else. See `AccountTestNow.tsx`.
   */
  readonly confirmed?: boolean
}

export function listAccounts(filter: AccountListFilter): Promise<readonly AccountView[]> {
  return request<readonly AccountView[]>({
    method: "GET",
    path: "/accounts",
    query: { status: filter.status, provider: filter.provider },
  })
}

export function createAccount(input: CreateAccountInput): Promise<AccountView> {
  return request<AccountView>({ method: "POST", path: "/accounts", body: input })
}

export function updateAccount(args: {
  readonly id: string
  readonly patch: UpdateAccountInput
}): Promise<AccountView> {
  return request<AccountView>({ method: "PATCH", path: `/accounts/${args.id}`, body: args.patch })
}

/** The non-destructive door: keeps the id, the pool membership and the usage history. */
export function disableAccount(id: string): Promise<AccountView> {
  return request<AccountView>({ method: "POST", path: `/accounts/${id}/disable` })
}

export interface AccountDeletedView extends DeletedView {
  readonly cleanup: "removed" | "deferred" | "not_applicable"
}

/** 409s naming every key whose scope would be narrowed. That sentence is the point. */
export function deleteAccount(id: string): Promise<AccountDeletedView> {
  return request<AccountDeletedView>({ method: "DELETE", path: `/accounts/${id}` })
}

export function recheckAccount(id: string): Promise<RecheckResult> {
  return request<RecheckResult>({ method: "POST", path: `/accounts/${id}/recheck` })
}

export function recheckAllAccounts(): Promise<readonly RecheckResult[]> {
  return request<readonly RecheckResult[]>({ method: "POST", path: "/accounts/recheck" })
}

/**
 * What "Discover models" answers. `saved: false` is a success, the same way `tested: false` is:
 * the upstream listed nothing, so nothing was written and the account still accepts any model
 * name. A listing that could not be read is a failure and arrives as an error instead.
 */
export interface DiscoverModelsResult {
  readonly accountId: string
  readonly models: readonly string[]
  readonly saved: boolean
  /** Listed ids the discovery added. It merges: an id already on the list is never removed. */
  readonly added: readonly string[]
  /** Ids on the account's list the catalogue did not carry — kept, for the operator to judge. */
  readonly notInCatalogue: readonly string[]
  readonly supportedModels: readonly string[] | null
  /** Safe to render as-is — the server never sends raw upstream or credential text here. */
  readonly message: string
  readonly latencyMs: number
}

/** What `PATCH /accounts/:id/models` answers: the list after the edit, and what moved. */
export interface SupportedModelsEditResult {
  readonly accountId: string
  readonly supportedModels: readonly string[] | null
  readonly added: readonly string[]
  readonly removed: readonly string[]
}

/** Add or remove single ids under the server's row lock — never a read-modify-write of the list. */
export function editAccountModels(input: {
  readonly id: string
  readonly add?: readonly string[]
  readonly remove?: readonly string[]
}): Promise<SupportedModelsEditResult> {
  return request<SupportedModelsEditResult>({
    method: "PATCH",
    path: `/accounts/${input.id}/models`,
    body: {
      ...(input.add === undefined ? {} : { add: input.add }),
      ...(input.remove === undefined ? {} : { remove: input.remove }),
    },
  })
}

/** One GET at the provider's own listing. Costs no tokens, so it needs no confirmation. */
export function discoverAccountModels(id: string): Promise<DiscoverModelsResult> {
  return request<DiscoverModelsResult>({
    method: "POST",
    path: `/accounts/${id}/models/discover`,
  })
}

export function testAccount(input: TestAccountInput): Promise<TestNowResult> {
  return request<TestNowResult>({
    method: "POST",
    path: `/accounts/${input.id}/test`,
    body: { model: input.model, confirmed: input.confirmed },
  })
}
