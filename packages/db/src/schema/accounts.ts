import {
  DEFAULT_ACCOUNT_BILLING,
  DEFAULT_ACCOUNT_PRIORITY,
  DEFAULT_ACCOUNT_WEIGHT,
  type Dialect,
  type ProviderPreferences,
  type VendProfile,
  type WindowTokenLimits,
} from "@multi-ai-router/core"
import { sql } from "drizzle-orm"
import {
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"
import { accountBilling, accountStatus, providerId } from "./enums"

/** Client model name -> the name this account's upstream expects (`sonnet` -> `glm-4.7`). */
export type ModelAliasMap = Record<string, string>

/**
 * The model ids an account's upstream accepts, **as the upstream names them** — the same side of
 * the alias map `model_aliases` points *at*. Discovered from the provider's own `/v1/models`, or
 * typed by the operator.
 */
export type SupportedModelList = string[]

/**
 * One id that left an account's `supported_models`, when and by whom. Kept so a request refused
 * for that id can say *why* in one hop: "removed at T by X" instead of a bare `model-unsupported`
 * (prod 2026-11-15: a hand-added id vanished in a "Discover models" overwrite and ~320 tasks
 * failed over 19 h before anyone connected the refusals to the edit).
 */
export interface SupportedModelRemoval {
  readonly model: string
  /** ISO-8601. A string because this lives in jsonb, which has no timestamp type. */
  readonly removedAt: string
  /** The audit actor of the write that removed it (`admin-api-token`, an SSO email, `system`). */
  readonly by: string
}

/**
 * An account's static egress proxy. `address` is `host:port`, the only part any endpoint or log
 * names; `sealed` is the whole proxy URL, userinfo included, under AES-256-GCM like `auth_material`.
 */
export interface StoredEgressProxy {
  readonly address: string
  readonly sealed: string
  /** The vendor inventory this proxy came from. Absent: a custom URL the operator typed. */
  readonly vendor?: string
  /** The vendor's own id for the proxy; with `vendor`, its identity across credential changes. */
  readonly vendorId?: string
  readonly country?: string | null
  /** Absent reads as `manual`: only `on-failure` lets `egress_proxy_check` move the account. */
  readonly replace?: "manual" | "on-failure"
}

/**
 * One credential to one provider. Many accounts per provider is the normal case
 * — five Claude subscriptions side by side is the point of the product — so
 * nothing here may key on `provider` alone. `label` is the human disambiguator.
 */
export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    label: text("label").notNull(),
    provider: providerId("provider").notNull(),
    status: accountStatus("status").notNull().default("active"),
    lifecycleVersion: integer("lifecycle_version").notNull().default(0),
    healthRecoveryVersion: integer("health_recovery_version").notNull().default(0),
    authRecoveryVersion: integer("auth_recovery_version").notNull().default(0),
    authorizationAttemptId: uuid("authorization_attempt_id"),

    /**
     * Whether this account is a per-token bill or a flat fee, which decides
     * whether its usage prices as real spend (`metered`) or as an attribution
     * (`notional`). Per account, because the same provider sells both: a z.ai or
     * Kimi coding plan uses the same endpoint and the same key shape as that
     * vendor's metered API, and only the operator knows which was bought.
     *
     * Defaulted from the provider's driver at write time and forced for the
     * providers sold only as a subscription — see
     * `services/accounts/rules.ts`. The column default is the metered case, the
     * one an unstated row means.
     */
    billing: accountBilling("billing").notNull().default(DEFAULT_ACCOUNT_BILLING),

    /**
     * AES-256-GCM ciphertext of the API key or OAuth token pair. Never returned
     * by any endpoint. NULL for Claude subscription accounts: those hold no
     * router-managed credential at all, only `configDir`.
     */
    authMaterial: text("auth_material"),

    /**
     * Claude subscription accounts only: one isolated `CLAUDE_CONFIG_DIR` per
     * account, on the persistent volume. Its contents are live credential
     * material owned by the Agent SDK, not by us.
     */
    configDir: text("config_dir"),

    /**
     * Refreshable OAuth accounts only (ChatGPT/Codex today). Drives the
     * per-account expiry-driven refresh schedule, which is rebuilt at boot.
     * NULL for API-key accounts and for Claude subscriptions — the SDK owns
     * those tokens and the router never schedules a refresh for them.
     */
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true, mode: "date" }),

    /**
     * Refreshable OAuth accounts only: the fingerprint of the credential whose one parked refresh
     * is already spent. A parked account earns a refresh only while this does not name its current
     * `authMaterial`, so any later credential write ends the spend with no code of its own. A
     * credential a parked refresh produced is born spent: rotating it mints new ciphertext, and a
     * provider that refuses every token must not earn a refresh per `401`.
     */
    authRefreshSpentOn: text("auth_refresh_spent_on"),

    /**
     * When this account last served a request. Written off the request path by the
     * usage recorder's batched drain, never on it (non-negotiable 8).
     *
     * Exists so "has this account gone unused" is one indexed question about the
     * account, rather than a `NOT EXISTS` over `usage_records` — a table retention
     * prunes, which would make "unused for a week" and "no surviving usage row"
     * silently the same question once the retention window is the shorter of the two.
     *
     * NULL means never used, or not since this column existed. The idle probe reads
     * NULL as idle, which is the safe direction: a connected-but-never-used
     * subscription is precisely the one whose refresh token expires unnoticed.
     */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),

    /**
     * Per-account base URL override. NULL means the provider driver's own
     * default (`03-providers.md` has the verified defaults per provider).
     *
     * This is what makes the `openai-compatible` / `anthropic-compatible`
     * escape hatches work at all — those providers have no default endpoint,
     * the operator supplies one.
     */
    baseUrl: text("base_url"),

    /**
     * Per-account surface override, for providers that expose more than one.
     * NULL means the driver's default dialect.
     *
     * z.ai is the motivating case: the same key works against an
     * Anthropic-dialect endpoint and an OpenAI-dialect one, and the account —
     * not the provider — records which was chosen, because the choice selects
     * the endpoint and the header form together.
     */
    dialect: text("dialect").$type<Dialect>(),

    /** Absent means the client's model name passes through unchanged. */
    modelAliases: jsonb("model_aliases").$type<ModelAliasMap>(),

    /**
     * The model ids this account's upstream accepts, upstream-side. NULL (and
     * `[]`) mean *unknown*, and unknown is passthrough, not exclusion: the
     * account serves whatever the client names. A non-empty list is a claim the
     * router will act on — it filters the account out of selection for anything
     * else, and it is what `GET /v1/models` enumerates.
     *
     * Populated by the operator, by `POST /:id/models/discover`, which reads
     * the provider's own listing and merges it in, and by the hourly
     * `model_catalog_refresh` sweep when {@link autoAddModels} is on. The sweep
     * only **adds** listed ids, never removes one, never brings back an id an
     * operator removed, and only extends a list that is already non-empty —
     * writing a first list onto an empty one would narrow a passthrough.
     *
     * **Written only through `editSupportedModels`** (row lock, one transaction),
     * never through the field-wise `update`: an id leaves this list only when a
     * caller named it, so a stale client or a catalog that never listed a
     * hand-added id cannot drop it (prod 2026-11-15).
     */
    supportedModels: jsonb("supported_models").$type<SupportedModelList>(),

    /**
     * The ids recently removed from {@link supportedModels}, with when and by
     * whom, bounded to `MODEL_REMOVAL_MEMORY_DAYS`. Read by routing only to
     * explain a `model-unsupported` refusal; it never admits or excludes an
     * account. NULL means nothing was removed inside the window.
     */
    supportedModelsRemoved: jsonb("supported_models_removed").$type<SupportedModelRemoval[]>(),

    /**
     * Whether the hourly catalog sweep adds ids the provider newly lists to a non-empty
     * {@link supportedModels}. Add-only; an operator who wants the list frozen turns it off.
     */
    autoAddModels: boolean("auto_add_models").notNull().default(true),

    /**
     * Operator-set token ceilings per quota window, keyed by `QuotaWindowKind`.
     *
     * **A number the operator chose, never one the provider stated.** Anthropic publishes no
     * numeric limit and its SDK reports a utilization only near a window's edge, so without this
     * the console has nothing to draw for most of every window. A ceiling here lets it show
     * consumption the router measured itself against a figure the operator owns — labelled as
     * configured wherever it is rendered, and read by nothing in routing, because a guess about
     * someone else's accounting must not decide which account serves a request.
     *
     * NULL, or a window absent from the map, means no bar for that window.
     */
    windowTokenLimits: jsonb("window_token_limits").$type<WindowTokenLimits>(),

    /**
     * Standing `provider` routing preferences for an aggregator that reads one (OpenRouter's
     * `sort` / `quantizations` / `allow_fallbacks` / …), merged into every request this account is
     * sent; a client's own fields win. Validated at the admin write, where an account of a provider
     * whose surface reads no such field is refused one (`services/accounts/rules.ts`).
     *
     * NULL means none: the body goes as before.
     */
    providerPreferences: jsonb("provider_preferences").$type<ProviderPreferences>(),

    /**
     * `generic-key` (key-vending) accounts only: how an app presents the leased key and where its
     * balance is read. NULL for every inference account. Validated at the admin write.
     */
    vendProfile: jsonb("vend_profile").$type<VendProfile>(),

    /** The HTTP proxy every call for this account leaves through. NULL means a direct connection. */
    egressProxy: jsonb("egress_proxy").$type<StoredEgressProxy>(),

    /** Bias for the `weighted` policy. */
    weight: integer("weight").notNull().default(DEFAULT_ACCOUNT_WEIGHT),
    /** Strict order for the `priority-failover` policy; lower is tried first. */
    priority: integer("priority").notNull().default(DEFAULT_ACCOUNT_PRIORITY),

    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    check("accounts_lifecycle_version_nonnegative", sql`${table.lifecycleVersion} >= 0`),
    check("accounts_health_recovery_version_nonnegative", sql`${table.healthRecoveryVersion} >= 0`),
    check("accounts_auth_recovery_version_nonnegative", sql`${table.authRecoveryVersion} >= 0`),
    // No index on `provider`, `status` or `last_used_at` (dropped in 0044): the table holds tens
    // of rows, nothing reads it by those columns alone, and an index on `last_used_at` made every
    // usage flush's stamp a non-HOT update (prod: 6 HOT of 179,229).
    // Two accounts sharing a config directory is cross-contamination of two
    // subscriptions, which is exactly what per-account isolation prevents.
    uniqueIndex("accounts_config_dir_key").on(table.configDir),
  ],
)

export type AccountRow = typeof accounts.$inferSelect
export type NewAccountRow = typeof accounts.$inferInsert
