import type { AccountBilling, Dialect, ProviderId } from "@multi-ai-router/core"
import { type DriverAccount, httpDriver, providerIsVend } from "../../providers"
import { type AdminFailure, type AdminResult, invalid, ok } from "../admin/result"
import { describeProvider, type ProviderDescriptor } from "./providers"

/**
 * What makes an account *configurable at all*, checked before anything is
 * written. Every rule here is derived from the provider registry, so a new
 * driver is validated correctly the day it lands and no list is maintained
 * twice.
 *
 * The rules exist because each of them is a failure that would otherwise
 * surface much later, as a routing error on somebody's request:
 *
 * - a provider with no implementation would be selected and then fail to serve;
 * - an `openai-compatible` account with no base URL has no address at all
 *   (`providers/base-url.ts` raises `NoHealthyAccountError` at selection time);
 * - a Claude subscription account with a router-held credential would be a
 *   token this router must never hold (CLAUDE.md non-negotiable 1);
 * - a local endpoint that authenticates nobody would otherwise be unusable
 *   without inventing a key to satisfy the form;
 * - a dialect the provider does not serve silently falls back to its default,
 *   so the operator's choice would be quietly ignored;
 * - a subscription-only provider marked `metered` would put a per-token charge
 *   in a spend column for tokens nobody was billed for;
 * - `provider` routing preferences on a surface that reads no such field would be
 *   stored and never sent — an operator believing fp8 was enforced when nothing was;
 * - a base URL moved to another host with no new credential would hand the stored one to it.
 */

/** The account state a rule judges — the row as it will be *after* the write. */
export interface AccountShape {
  readonly provider: ProviderId
  readonly hasCredential: boolean
  readonly configDir: string | null
  readonly baseUrl: string | null
  readonly dialect: Dialect | null
  /** Whether the account will hold `provider` routing preferences after the write. */
  readonly hasProviderPreferences?: boolean
  /** What the operator asked for, or absent to take the provider's default. */
  readonly billing?: AccountBilling
  /** Whether the account will hold a key-vending profile after the write. */
  readonly hasVendProfile?: boolean
}

export function checkAccountShape(shape: AccountShape): AdminResult<ProviderDescriptor> {
  const provider = describeProvider(shape.provider)

  const failure =
    unimplemented(provider) ??
    credentialRule(provider, shape) ??
    baseUrlRule(provider, shape) ??
    dialectRule(provider, shape) ??
    billingRule(provider, shape) ??
    providerPreferencesRule(provider, shape) ??
    vendProfileRule(provider, shape)

  return failure === null ? ok(provider) : { ok: false, failure }
}

/**
 * What this account is billed as, once the operator's answer and the provider's have both been
 * heard. Only ever reached after {@link checkAccountShape} accepted the pair, so the fixed case
 * here is a restatement, not a second rule: a subscription-only provider is its own answer.
 */
export function resolveBilling(
  provider: ProviderDescriptor,
  requested: AccountBilling | undefined,
): AccountBilling {
  if (provider.billingFixed) return provider.defaultBilling
  return requested ?? provider.defaultBilling
}

/** The account state an endpoint move is judged against. */
type EndpointHolder = DriverAccount & { readonly authMaterial: string | null }

/**
 * A stored credential stays with the host it was given for. An edit that moves the account to
 * another origin has to bring the credential with it: otherwise whoever may edit accounts could
 * name a host of their own and read the upstream key out of the next request's headers, which no
 * admin endpoint may disclose (CLAUDE.md non-negotiable 3). A path change on the same origin is
 * not a move. The dialect is part of the question: it picks the surface, and so the pinned host.
 */
export function checkEndpointMove(
  current: EndpointHolder,
  patch: {
    readonly baseUrl?: string | null | undefined
    readonly dialect?: Dialect | null | undefined
    readonly credential?: string | undefined
  },
): AdminResult<null> {
  if (patch.baseUrl === undefined && patch.dialect === undefined) return ok(null)
  if (patch.credential !== undefined || current.authMaterial === null) return ok(null)
  const moved = {
    ...current,
    ...(patch.baseUrl === undefined ? {} : { baseUrl: patch.baseUrl }),
    ...(patch.dialect === undefined ? {} : { dialect: patch.dialect }),
  }
  if (upstreamOrigin(current) === upstreamOrigin(moved)) return ok(null)
  return invalid(
    `this edit would send the account's stored credential to another host. Send "credential" in the same request, or add the new endpoint as its own account`,
    "credential_required_for_new_endpoint",
  )
}

/**
 * A proxy on a plain `http` endpoint is handed the request, credential and all: there is no tunnel.
 * Judged on the account as it will be after the write, whichever of the three moved.
 */
export function checkProxiedPlaintext(
  account: DriverAccount & { readonly label: string; readonly hasCredential: boolean },
): AdminResult<null> {
  if (!account.hasCredential || upstreamBase(account)?.protocol !== "http:") return ok(null)
  return invalid(
    `account "${account.label}" would reach a plain http endpoint through its egress proxy, so the proxy would read its credential. Use an https endpoint, or clear the proxy`,
    "egress_proxy_plaintext",
  )
}

/** The origin this account's requests go to, or `null` when it resolves to none. */
export function upstreamOrigin(account: DriverAccount): string | null {
  return upstreamBase(account)?.origin ?? null
}

/**
 * Where this account's requests go, or `null` when its provider is not HTTP or has no endpoint. A
 * vend account's key goes to its own `baseUrl` (the balance probe), so an endpoint move is judged
 * on that address exactly as an HTTP provider's is.
 */
export function upstreamBase(account: DriverAccount): URL | null {
  if (providerIsVend(account.provider)) return URL.parse(account.baseUrl ?? "")
  try {
    return httpDriver(account.provider)?.resolveBaseUrl(account) ?? null
  } catch {
    return null
  }
}

function unimplemented(provider: ProviderDescriptor): AdminFailure | null {
  if (provider.creatable) return null
  return failure(
    `provider "${provider.id}" has no implementation, so no account can use it: ${provider.reason ?? "not implemented"}`,
    "provider_unimplemented",
  )
}

/**
 * A Claude subscription holds no router-managed credential — its tokens live in
 * an isolated `CLAUDE_CONFIG_DIR` owned by the Agent SDK. Every other provider
 * is the exact opposite: a credential is the whole account.
 *
 * `configDir` is never operator input (`schemas.ts` has no field for it), so the
 * two rules about it read as assertions on what the service is about to write:
 * one directory for the providers that need one, none for the providers that do
 * not. They can still fire on an update, for a row predating the router owning
 * the path.
 */
function credentialRule(provider: ProviderDescriptor, shape: AccountShape): AdminFailure | null {
  if (provider.requiresConfigDir) {
    if (shape.hasCredential) {
      return failure(
        `provider "${provider.id}" is served by the Claude Agent SDK and must not be given a credential: its tokens live in its own CLAUDE_CONFIG_DIR`,
        "credential_not_accepted",
      )
    }
    if (shape.configDir === null) {
      return failure(
        `provider "${provider.id}" has no config directory: it is served from one isolated CLAUDE_CONFIG_DIR per account, assigned by the router`,
        "config_dir_required",
      )
    }
    return null
  }

  if (shape.configDir !== null) {
    return failure(
      `provider "${provider.id}" is served over HTTP and has no config directory`,
      "config_dir_not_accepted",
    )
  }
  if (shape.hasCredential || optionalCredential(provider)) return null
  return failure(`provider "${provider.id}" requires "credential"`, "credential_required")
}

/**
 * The two providers that may be created empty, both asked of the descriptor rather than listed by
 * id — a provider gaining either property becomes creatable that way the day its driver file lands
 * (CLAUDE.md non-negotiable 12):
 *
 * - one the router logs in to *itself*. `POST /:id/connect` mints the credential, and the row has to
 *   exist before the authorization so the one-shot `state` has something to bind to
 *   (docs/idea/07-security.md, "Pending rows"). Pasting a token set by hand is still allowed — that
 *   is an import, not a second way to authenticate.
 * - one whose upstream authenticates nobody (`authKind: "none"`, a local `ollama`). A credential is
 *   accepted here too, for the same endpoint behind a reverse proxy that does check one; what this
 *   permits is its *absence*.
 */
function optionalCredential(provider: ProviderDescriptor): boolean {
  return provider.connectFlow !== null || provider.authKind === "none"
}

function baseUrlRule(provider: ProviderDescriptor, shape: AccountShape): AdminFailure | null {
  if (!provider.requiresBaseUrl || shape.baseUrl !== null) return null
  return failure(
    `provider "${provider.id}" has no default endpoint and requires "baseUrl"`,
    "base_url_required",
  )
}

function dialectRule(provider: ProviderDescriptor, shape: AccountShape): AdminFailure | null {
  if (shape.dialect === null || provider.supportedDialects.includes(shape.dialect)) return null
  return failure(
    `provider "${provider.id}" does not serve the "${shape.dialect}" dialect; it serves ${list(provider.supportedDialects)}`,
    "dialect_unsupported",
  )
}

/**
 * A flat-fee plan sold under a metered provider's endpoint is the operator's fact to record — the
 * router cannot see it from the wire. The reverse has no meaning: a Claude Max or ChatGPT plan has
 * no per-token price at all, so calling one `metered` would report an invented charge as spend.
 */
function billingRule(provider: ProviderDescriptor, shape: AccountShape): AdminFailure | null {
  if (shape.billing === undefined || !provider.billingFixed) return null
  if (shape.billing === provider.defaultBilling) return null
  return failure(
    `provider "${provider.id}" is sold only as a subscription and has no per-token price, so its accounts are always billed as "${provider.defaultBilling}"`,
    "billing_fixed",
  )
}

function providerPreferencesRule(
  provider: ProviderDescriptor,
  shape: AccountShape,
): AdminFailure | null {
  if (shape.hasProviderPreferences !== true || provider.providerPreferences) return null
  return failure(
    `provider "${provider.id}" reads no request "provider" routing object, so "providerPreferences" would never be sent; only an aggregator that routes between endpoints (openrouter) takes them`,
    "provider_preferences_unsupported",
  )
}

/** A vend account needs its profile to be leasable; any other account has no use for one. */
function vendProfileRule(provider: ProviderDescriptor, shape: AccountShape): AdminFailure | null {
  const holds = shape.hasVendProfile === true
  if (provider.transport === "vend" && !holds)
    return failure(
      `provider "${provider.id}" requires "vendProfile": how apps present the leased key`,
      "vend_profile_required",
    )
  if (provider.transport !== "vend" && holds)
    return failure(
      `provider "${provider.id}" serves inference and takes no "vendProfile"; only generic-key accounts are vended`,
      "vend_profile_not_accepted",
    )
  return null
}

function list(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.map((value) => `"${value}"`).join(", ")
}

function failure(message: string, code: string): AdminFailure {
  return { status: 400, code, message }
}
