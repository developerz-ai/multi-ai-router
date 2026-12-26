import { expect, test } from "bun:test"
import { getTableColumns, getTableName, is } from "drizzle-orm"
import { PgEnumColumn, PgTable } from "drizzle-orm/pg-core"
import * as schema from "../../src/schema/index"

/**
 * The router stores counters, credentials and configuration, never a prompt, an answer or request
 * data (docs/idea/07-security.md#what-is-stored-and-what-is-not). A column that can hold any text is
 * where that would break, so each one is listed here under what it holds.
 *
 * A new column fails this test until it is added. Before you add one: if a request's content could
 * reach it, do not store it. Count it, or keep a hash.
 */
const HOLDS: Readonly<Record<string, readonly string[]>> = {
  "a value the client chose to send as a label, cut to a fixed length": [
    "sessions.key", // the session header, 200 characters; without one, a hash
    "usage_records.session_key", // the same value
    "usage_records.client_request_id", // x-request-id, 128 characters of [A-Za-z0-9_.:-]
    "audit_events.actor_says", // x-admin-actor, 200 characters, redacted
    "audit_events.user_agent", // 200 characters
    "audit_events.request_id", // x-request-id of an admin request
    "key_leases.detail", // what an app reported about a leased key, 500 characters, redacted
  ],
  "a model name": [
    "model_catalog.model_id",
    "model_catalog.resolved_model",
    "model_tries.model_id",
    "openrouter_model_prices.model_id",
    "price_overrides.model",
    "usage_attempt_daily_v2.model",
    "usage_records.model",
    "usage_records.upstream_model",
    "usage_request_daily_v2.model",
    "usage_request_terminals.model",
    "usage_request_terminals.upstream_model",
  ],
  "a word from a fixed list in the code": [
    "account_breakers.cooldown_reason",
    "account_egress_health.last_outcome",
    "account_egress_health.repair",
    "account_recoveries.state",
    "account_recoveries.reason",
    "account_replica_leases.state",
    "accounts.dialect",
    "admin_login_throttle_buckets.namespace",
    "admin_login_throttle_namespaces.namespace",
    "api_keys.purpose",
    "audit_events.kind",
    "audit_events.subject_type",
    "audit_events.actor_kind",
    "key_leases.reported_state",
    "model_catalog.context_source",
    "model_catalog.listing_source",
    "oauth_states.provider",
    "pools.kind",
    "quota_windows.window",
    "quota_windows.evidence_state",
    "sessions.fingerprint_source",
    "usage_attempt_daily_v2.basis",
    "usage_history_state.id",
    "usage_records.ingress_dialect",
    "usage_records.egress_mode",
    "usage_records.error_class",
    "usage_records.outcome",
    "usage_reports.delivery_status",
    "usage_request_daily_v2.basis",
    "usage_request_terminals.outcome",
    "usage_request_terminals.error_class",
    "usage_request_terminals.attribution_kind",
  ],
  "a name or setting the operator typed": [
    "accounts.label",
    "accounts.config_dir",
    "accounts.base_url",
    "accounts.model_aliases",
    "accounts.supported_models",
    "accounts.supported_models_removed",
    "accounts.window_token_limits",
    "accounts.provider_preferences",
    "accounts.vend_profile",
    "api_keys.name",
    "api_keys.owner",
    "api_keys.tool",
    "api_key_tombstones.name",
    "api_key_tombstones.owner",
    "api_key_tombstones.tool",
    "pools.name",
  ],
  "a credential, encrypted or hashed, or the part of one that is shown": [
    "accounts.auth_material",
    "accounts.egress_proxy",
    "admin_credentials.password_hash",
    "admin_sessions.id_hash",
    "admin_sessions.csrf_token",
    "api_keys.value",
    "api_keys.prefix",
    "api_key_tombstones.prefix",
    "oauth_states.state",
    "oauth_states.code_verifier",
    "oauth_states.nonce",
  ],
  "a hash, an id or a counter": [
    "account_breakers.credential_fingerprint",
    "account_egress_health.assignment",
    "account_recoveries.credential_fingerprint",
    "account_recoveries.quota_revisions",
    "account_replica_leases.storage_identity",
    "account_replica_leases.handoff_seen",
    "accounts.auth_refresh_spent_on",
    "admin_credentials.id",
    "sessions.sdk_session_id",
    "sessions.lineage_state", // SHA-256 of each message and the SDK's message ids
  ],
  "who changed what in the admin plane": [
    "admin_login_throttle_buckets.key",
    "admin_sessions.username",
    "audit_events.subject_id",
    "audit_events.detail",
    "audit_events.actor",
    "audit_events.client_ip",
    "oauth_states.redirect_uri",
    "oauth_states.initiated_by",
  ],
  "what a provider lists about a model": ["model_catalog.reasoning"],
  "the error of the router's own background work, redacted and cut": [
    "scheduled_task_runs.error",
    "usage_reports.last_error",
  ],
  "the currency code of a balance": ["account_balances.currency"],
  "a week of usage totals": ["usage_reports.payload"],
}

/** Types that hold a number, a time, an id or a yes/no. Any other type can hold text. */
const NOT_TEXT = /^(uuid|date|boolean|smallint|integer|bigint|double precision|numeric|timestamp)\b/

test("every column that can hold text is listed under what it holds", () => {
  const columns = Object.values(schema)
    .filter((entry) => is(entry, PgTable))
    .flatMap((table) =>
      Object.values(getTableColumns(table))
        .filter((column) => !is(column, PgEnumColumn))
        .filter(
          (column) => !NOT_TEXT.test(column.getSQLType()) || column.getSQLType().endsWith("]"),
        )
        .map((column) => `${getTableName(table)}.${column.name}`),
    )
  expect(columns.toSorted()).toEqual(Object.values(HOLDS).flat().toSorted())
})
