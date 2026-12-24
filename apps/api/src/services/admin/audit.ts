import type { AuditActorKind } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { redact } from "../../logging/redact"
import { currentAuditContext } from "./audit-context"

/**
 * Every admin-plane mutation writes one `AuditEvent`. Append-only, and it never
 * carries credential material — docs/idea/04-api-keys-and-access.md ("Every
 * mint, edit, and revocation writes an `AuditEvent`. Audit events never contain
 * key material. A key reveal is itself an audited read.")
 *
 * The guarantee is enforced here rather than trusted at each call site: every
 * detail object goes through the one tested redactor before it reaches the
 * repository, so a field a future caller adds carelessly is scrubbed by name
 * (`*token*`, `*secret*`, `*credential*`, `*password*`) and by value (a
 * `mar_live_…` string, a `sk-…` string, a `Bearer …` string) rather than
 * written. There is deliberately no way to bypass it.
 */

/** The subset of `AuditRepository` this recorder needs. Structural, so a test needs no database. */
export interface AuditSink {
  append(input: {
    readonly kind: string
    readonly subjectType?: string | null
    readonly subjectId?: string | null
    readonly detail?: Record<string, unknown> | null
    readonly actor?: string | null
    readonly actorKind?: AuditActorKind | null
    readonly actorSays?: string | null
    readonly clientIp?: string | null
    readonly userAgent?: string | null
    readonly requestId?: string | null
  }): Promise<unknown>
}

export interface AuditEventInput {
  /** `account.created`, `key.revoked`, `policy.changed`. */
  readonly kind: string
  readonly subjectType: string
  /**
   * Required, and deliberately not `string | null`. Some subjects have no row — a setting, the
   * admin identity itself — and the temptation is to loosen this for them. Loosening it would
   * drop every one of those events into a single bucket the console's subject filter cannot
   * separate; naming a stable id instead (the setting's name, the configured username) keeps one
   * axis that always answers "what was this about". See `AUDIT_SUBJECTS`.
   */
  readonly subjectId: string
  /** What changed, in operator terms. Never a value — always a name, a count, or a flag. */
  readonly detail?: Record<string, unknown>
}

export interface AuditRecorder {
  record(event: AuditEventInput): Promise<void>
}

/** The kinds the admin API writes. One place, so the console can filter on a known set. */
export const AUDIT_KINDS = {
  accountCreated: "account.created",
  accountUpdated: "account.updated",
  accountDisabled: "account.disabled",
  accountDeleted: "account.deleted",
  /** A subscription login completed against this account's own config directory. */
  accountConnected: "account.connected",
  /**
   * An account that was already connected got a working login back — either the operator re-ran the
   * CLI flow against the existing row, or a probe found the credential healthy and cleared
   * `needs_reauth`. Distinct from `account.connected` so the log separates a first login from a
   * repair, which is the difference between onboarding and an incident.
   */
  accountReauthorized: "account.reauthorized",
  /**
   * An operator pressed "Re-check now" and it took effect. A refused re-check — inside the
   * server-side cooldown — writes nothing, because nothing happened.
   */
  accountRechecked: "account.rechecked",
  /**
   * An operator pressed "Test now" and it ran — a real, opt-in completion against the account's own
   * credential, distinct from a re-check because it actually spends a request (and, on the
   * Agent-SDK path, a subprocess turn). A refused test — inside its cooldown, or declined for lack
   * of confirmation — writes nothing, same as a refused re-check.
   */
  accountTested: "account.tested",
  /**
   * An operator asked an account's upstream what models it serves. Separate from `account.updated`
   * — which the resulting write records on its own — because the question is worth its own row:
   * "when did this router last believe that catalog" is a different question from "who edited the
   * field", and only one of them is answerable by a timer-free deployment.
   */
  accountModelsDiscovered: "account.models_discovered",
  /**
   * An account's `supportedModels` list changed — by "Discover models", the add/remove operation,
   * the full replace or the account `PATCH`. `detail.added` / `detail.removed` carry the ids and
   * `detail.source` what made the change; the caller is the row's actor. An edit that changed
   * nothing writes none (`services/accounts/supported-models-writer.ts`).
   */
  accountSupportedModelsChanged: "account.supported_models_changed",
  /**
   * `egress_proxy_check` moved an account off a dead proxy. Addresses only: a proxy's userinfo is a
   * credential. An operator's own assignment is `account.updated`.
   */
  accountEgressProxyReplaced: "account.egress_proxy_replaced",
  keyCreated: "key.created",
  keyUpdated: "key.updated",
  keyRevealed: "key.revealed",
  /**
   * The client an operator approved fetched its key (`services/device-grant`): once per approval,
   * under the address that fetched it. Not `key.revealed`: no person read the value.
   */
  keyDelivered: "key.delivered",
  keyRevoked: "key.revoked",
  keyDeleted: "key.deleted",
  /** An operator refused a client's request for a key. An approval is that key's `key.created`. */
  connectDenied: "connect.denied",
  poolCreated: "pool.created",
  poolUpdated: "pool.updated",
  poolDeleted: "pool.deleted",
  /**
   * The one pool edit that moves every future request. It is separate from `pool.updated`
   * because "why did traffic move to that account" has to be answerable by filtering a single
   * kind — folded in, the answer is buried among twenty renames and membership tweaks that
   * changed nothing about selection.
   */
  policyChanged: "policy.changed",
  /**
   * A setting the router reads at runtime moved. Distinct from every `*.updated` kind because
   * its subject is a name rather than a row (see `AUDIT_SUBJECTS.settings`), and because a
   * secret-valued setting records that name and nothing else — old → new is only ever written
   * for the settings whose values are safe to keep.
   */
  settingsChanged: "settings.changed",
  /**
   * An operator's re-send posted the week's usage report to the Discord channel — or tried and
   * failed (issue #229). One row per re-send call that made a request; `detail.outcome` carries
   * `sent`/`failed` because the kind name alone would mislead on the failure. The automatic task
   * does not write here (it is not an operator act); its trail is `usage_reports` plus the task
   * run record. A not-configured re-send writes nothing: no request happened.
   */
  usageReportDelivered: "usage_report.delivered",
  /**
   * A credential authenticated on the admin plane. Alone among these kinds it records that
   * nothing changed: it is the row every later mutation is correlated back to when an operator
   * asks who was holding the console at the time.
   */
  adminLogin: "admin.login",
  /**
   * A rejected credential, or an attempt refused while the login is locked out. Separate from
   * `admin.login` so the count stands on its own — a wall of these is what an online guessing
   * attack looks like from the log's side, and mixed in with successes it is invisible.
   */
  adminLoginFailed: "admin.login_failed",
  /**
   * A session ended on purpose. Kept apart from expiry, which writes nothing at all: an operator
   * who logged out and one whose idle window ran out are not the same fact about a session.
   */
  adminLogout: "admin.logout",
  /**
   * `bin/admin` changed who can sign in, or signed operators out. Run on the host with no session,
   * so the row is `system` saying the command. The password and its hash are in no row.
   */
  adminPasswordSet: "admin.password_set",
  adminPasswordRemoved: "admin.password_removed",
  adminSessionsRevoked: "admin.sessions_revoked",
  /**
   * Key vending (plan 101): a router key leased a `generic-key` account's key, or reported it
   * exhausted / rate limited / invalid. Names and ids only — the leased key is in no audit row.
   * The only kinds written from the data plane, under the presenting router key's name.
   */
  leaseIssued: "lease.issued",
  leaseReported: "lease.reported",
} as const

export const AUDIT_SUBJECTS = {
  account: "account",
  key: "api_key",
  pool: "pool",
  /** A client's request for a key; its subject id is the user code, the one name it ever has. */
  connectRequest: "connect_request",
  /**
   * A setting has no row id, so its subject id is its stable name — `"price_overrides"`. The
   * name is chosen by us and never by a caller, which is what keeps it usable as a filter.
   */
  settings: "settings",
  /** A stored weekly report; its subject id is the week's `period_start` (a UTC Monday). */
  usageReport: "usage_report",
  /**
   * The single admin identity this deployment has. Its subject id is the stable
   * `admin` category; the OIDC-asserted email and subject are recorded in the
   * event detail only after verification, so a failed callback cannot choose an
   * append-only subject id.
   */
  admin: "admin",
  /** A key-vending lease; its subject id is the lease id. */
  lease: "key_lease",
} as const

/** The `actor` a row records when it reached the recorder with no caller in context. */
export const UNKNOWN_ACTOR = "unknown"

/**
 * Stamps the caller from `currentAuditContext()` onto every append (`./audit-context.ts`).
 *
 * A write with no caller in context is a bug in whatever path reached here — but the change it
 * records has already happened, and refusing the row would only lose the evidence (D4: bookkeeping
 * never blocks an operator). So it is written as `unattributed` / `unknown` and the bug is reported
 * once, as an error line naming the kind. Only that path is guaranteed not to throw: a failing
 * `sink.append` still rejects, because callers inside a transaction rely on it to roll back.
 */
export function createAuditRecorder(sink: AuditSink, logger: Pick<Logger, "error">): AuditRecorder {
  return {
    record: async (event) => {
      const caller = currentAuditContext()
      if (caller === undefined) {
        logger.error("audit event without a caller", {
          component: "audit",
          kind: event.kind,
          subjectType: event.subjectType,
          subjectId: event.subjectId,
          remedy:
            "run this path under runWithAuditContext (services/admin/audit-context.ts); the row was written as unattributed",
        })
      }
      await sink.append({
        kind: event.kind,
        subjectType: event.subjectType,
        subjectId: event.subjectId,
        detail: event.detail === undefined ? null : redact(event.detail),
        actor: caller?.actor ?? UNKNOWN_ACTOR,
        actorKind: caller?.actorKind ?? "unattributed",
        actorSays: caller?.says ?? null,
        clientIp: caller?.clientIp ?? null,
        userAgent: caller?.userAgent ?? null,
        requestId: caller?.requestId ?? null,
      })
    },
  }
}
