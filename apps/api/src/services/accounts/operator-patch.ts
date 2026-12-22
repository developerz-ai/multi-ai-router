import type { AccountRepository, AccountRow } from "@multi-ai-router/db"
import { providerIsVend } from "../../providers"
import type { CredentialCipher } from "../crypto/cipher"
import { describeProvider } from "./providers"
import type { UpdateAccountBody } from "./schemas"

/** `undefined` leaves the stored value; `null` clears it. Both are meaningful. */
export function resolve<T>(patched: T | null | undefined, current: T | null): T | null {
  return patched === undefined ? current : patched
}

/**
 * The field-wise patch an operator's `PATCH /:id` writes — every field the body names and nothing
 * else, with the credential sealed on the way in. `supportedModels` is not here: it moves only
 * through the list writer. Enabling an account that awaits its first sign-in puts it back to waiting.
 */
export function operatorPatch(
  account: Pick<AccountRow, "provider" | "authMaterial">,
  body: UpdateAccountBody,
  cipher: Pick<CredentialCipher, "encrypt">,
): Parameters<AccountRepository["update"]>[1] {
  return {
    ...(body.label === undefined ? {} : { label: body.label }),
    ...(body.credential === undefined ? {} : { authMaterial: cipher.encrypt(body.credential) }),
    ...(body.baseUrl === undefined ? {} : { baseUrl: body.baseUrl }),
    ...(body.dialect === undefined ? {} : { dialect: body.dialect }),
    ...(body.modelAliases === undefined ? {} : { modelAliases: body.modelAliases }),
    ...(body.windowTokenLimits === undefined ? {} : { windowTokenLimits: body.windowTokenLimits }),
    ...(body.providerPreferences === undefined
      ? {}
      : { providerPreferences: body.providerPreferences }),
    ...(body.vendProfile === undefined ? {} : { vendProfile: body.vendProfile }),
    ...(body.autoAddModels === undefined ? {} : { autoAddModels: body.autoAddModels }),
    ...(body.weight === undefined ? {} : { weight: body.weight }),
    ...(body.priority === undefined ? {} : { priority: body.priority }),
    ...(body.billing === undefined ? {} : { billing: body.billing }),
    ...(body.status === undefined
      ? {}
      : {
          status:
            body.status === "active" &&
            awaitsSignIn(account.provider, account.authMaterial ?? body.credential)
              ? "needs_reauth"
              : body.status,
        }),
  }
}

/**
 * A row that exists only so an authorization can bind to it is not routable yet, and `needs_reauth`
 * is exactly that state: excluded from selection, visible in the console as "connect me", cleared by
 * the connect flow and by nothing else.
 */
export function awaitsSignIn(
  provider: AccountRow["provider"],
  credential: string | null | undefined,
): boolean {
  return describeProvider(provider).connectFlow === "oauth" && (credential ?? null) === null
}

/**
 * One status the operator does not name: a **vend** account parked on its key (`needs_reauth`, or
 * `exhausted` by an app's report) is ready again the moment its key is replaced — that edit *is*
 * the exit the parked state names (docs/plans/2026/12/06/101-key-vending/overview.md). Which status
 * it holds is the repository's to judge, on the row it writes.
 */
export function unparksVend(
  account: Pick<AccountRow, "provider">,
  body: Pick<UpdateAccountBody, "credential" | "status">,
): boolean {
  return (
    body.credential !== undefined && body.status === undefined && providerIsVend(account.provider)
  )
}
