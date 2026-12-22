import type { AccountStatus, ProviderId, QuotaWindowState } from "@multi-ai-router/core"
import type { AccountRow } from "../schema/accounts"
import type { OauthStateInitiator, OauthStateRow } from "../schema/oauth-states"
import type { UpdateAccountInput } from "./account-types"

export interface AccountObservation {
  /** Undefined retains legacy observation behavior; null fences absence of a recovery row. */
  readonly recoveryGeneration?: string | null
  /** External operator checks may mutate only while their durable lease is owned. */
  readonly operatorCheckToken?: string
  readonly healthRecoveryVersion?: number
  readonly authRecoveryVersion?: number
  readonly lifecycleVersion: number
  readonly authMaterial: string | null
  readonly status: AccountStatus
}
export interface AccountLifecycleMethods {
  saveRefreshedCredential(input: {
    id: string
    expectedAuthMaterial: string
    authMaterial: string
    tokenExpiresAt: Date | null
    now: Date
  }): Promise<AccountRow | undefined>
  /**
   * The refresh of a parked account: the grant lands and `needs_reauth` ends in one transaction, so
   * a crash cannot leave a good token behind a parked row. The new credential is born spent.
   */
  reviveRefreshedCredential(input: {
    id: string
    expectedAuthMaterial: string
    authMaterial: string
    tokenExpiresAt: Date | null
    now: Date
  }): Promise<AccountRow | undefined>
  /** Records that this credential's one parked refresh ran and did not bring it back. */
  spendAuthRefresh(input: {
    id: string
    expectedAuthMaterial: string
    now: Date
  }): Promise<AccountRow | undefined>
  /** An operator's re-check buys one more attempt on the credential already held. */
  releaseAuthRefresh(input: {
    id: string
    expectedAuthMaterial: string
    now: Date
  }): Promise<AccountRow | undefined>
  transitionObservedStatus(input: {
    id: string
    expected: AccountObservation
    status: AccountStatus
    quotaWindows?: readonly QuotaWindowState[]
    now: Date
  }): Promise<AccountRow | undefined>
  /** A patch that replaces the credential also ends the account's active key-vending leases. */
  updateOperatorAccount(input: {
    id: string
    patch: UpdateAccountInput
    /**
     * Lift `needs_reauth` or `exhausted` to `active`, judged on the status the row holds when it is
     * written, so another tab's `disabled` stands. For a patch that names no status.
     */
    unpark?: boolean
    /**
     * The provider gets its credential from a sign-in. Enabling a row that holds none, judged when it
     * is written, puts it back to `needs_reauth`: only the sign-in ends that.
     */
    signsIn?: boolean
    now: Date
  }): Promise<AccountRow | undefined>
  recoverObservedAuthentication(input: {
    id: string
    expected: AccountObservation & { status: "needs_reauth" }
    now: Date
  }): Promise<AccountRow | undefined>
  /** Successful CLI completion fences operator intent; background status may change without L. */
  confirmAccountAuthorization(input: {
    id: string
    expected: Pick<AccountObservation, "lifecycleVersion" | "authMaterial">
    now: Date
  }): Promise<AccountRow | undefined>
}
export interface AccountAuthorizationMethods {
  beginAccountAuthorization(input: {
    id: string
    expectedProvider: ProviderId
    attempt: {
      id: string
      state: string
      /** Already encrypted by caller. */
      codeVerifier: string
      /**
       * Already encrypted by caller. Set only by a device-code attempt, whose upstream handle
       * travels here; `null` for every authorization-code attempt (the column's admin-OIDC use).
       */
      nonce?: string | null
      redirectUri: string
      expiresAt: Date
      /** Who started it — the start request's audit context, or null where there was none. */
      initiatedBy?: OauthStateInitiator | null
    }
    now: Date
  }): Promise<{ account: AccountRow; pending: OauthStateRow } | undefined>
  cancelAccountAuthorization(input: { id: string; now: Date }): Promise<
    | {
        account: AccountRow
        cancelled: boolean
      }
    | undefined
  >
  commitAuthorization(input: {
    id: string
    expectedLifecycleVersion: number
    attemptId: string
    /** Already encrypted by caller. */
    authMaterial: string
    tokenExpiresAt: Date | null
    now: Date
  }): Promise<AccountRow | undefined>
}

/** These methods extend existing AccountRepository, rather than replacing ordinary methods. */
export type AddedAccountRepositoryMethods = AccountLifecycleMethods & AccountAuthorizationMethods
