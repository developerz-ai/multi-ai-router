import type { AccountStatus } from "@multi-ai-router/core"
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { type AccountRow, accounts } from "../schema/accounts"
import { quotaWindows } from "../schema/quota-windows"
import { sessions } from "../schema/sessions"
import { createAccountAuthorization } from "./account-authorization"
import { createAccountEgressMethods } from "./account-egress"
import { createAccountLifecycle } from "./account-lifecycle"
import { createSupportedModelsMethods } from "./account-supported-models"
import type { AccountListFilter, AccountRepository } from "./account-types"
import { withAdminMutationRetry } from "./admin-mutation-conflict"
import { createBackgroundAccountEligibility } from "./background-account-eligibility"
import { createObservedQuotaWindowMutation } from "./observed-quota-window"
import { createQuotaWindowMutations } from "./quota-window-mutations"

/**
 * Repositories own SQL. Services call these methods and never write a query
 * inline — this file is the only place that knows `accounts` and
 * `quota_windows` are tables.
 *
 * **Ciphertext in, ciphertext out.** `authMaterial` crosses this boundary as the
 * AES-256-GCM envelope and nothing else: encryption happens in the service layer
 * before `create`, decryption happens in the service layer after a read, and no
 * method here returns — or is allowed to return — plaintext credential material
 * (docs/reusable-code.md: encryption is explicitly *not* a `packages/db`
 * concern). A Claude subscription account has no `authMaterial` at all; its
 * credentials live in `configDir`, owned by the Agent SDK.
 *
 * Many accounts per provider is the normal case, so nothing here keys on
 * `provider` alone.
 */
export type {
  AccountListFilter,
  AccountRepository,
  AccountSummaryRow,
  CreateAccountInput,
  UpdateAccountInput,
} from "./account-types"

export interface AccountRepositoryOptions {
  /** Runtime injects the configured duration; 30s fallback supports standalone/test factories. */
  readonly recoveryCooldownMs?: number
  /**
   * `markUsed` skips an account whose stamp is younger than this. Its readers are the idle probe
   * (week-granular) and a console timestamp, so stamping on every one-second usage flush rewrote
   * each busy account row — ciphertext and jsonb included — for no reader. `0` stamps every flush.
   */
  readonly lastUsedMinIntervalMs?: number
}

/** The `lastUsedMinIntervalMs` a standalone factory gets. */
export const ACCOUNT_LAST_USED_MIN_INTERVAL_DEFAULT_MS = 60_000
export function createAccountRepository(
  db: DatabaseExecutor,
  options: AccountRepositoryOptions = {},
): AccountRepository {
  const recoveryCooldownMs = options.recoveryCooldownMs ?? 30_000
  const lastUsedMinIntervalMs =
    options.lastUsedMinIntervalMs ?? ACCOUNT_LAST_USED_MIN_INTERVAL_DEFAULT_MS
  const lifecycle = createAccountLifecycle(db, recoveryCooldownMs)
  const setStatus = async (
    id: string,
    status: AccountStatus,
    now: Date,
  ): Promise<AccountRow | undefined> => {
    const rows = await db
      .update(accounts)
      .set({ status, updatedAt: now })
      .where(eq(accounts.id, id))
      .returning()
    return rows[0]
  }

  return {
    ...lifecycle,
    ...createAccountAuthorization(db, recoveryCooldownMs),
    ...createSupportedModelsMethods(db),
    ...createAccountEgressMethods(db),
    create: async (input) => {
      const rows = await db
        .insert(accounts)
        .values({
          ...(input.id === undefined ? {} : { id: input.id }),
          label: input.label,
          provider: input.provider,
          ...(input.status === undefined ? {} : { status: input.status }),
          authMaterial: input.authMaterial ?? null,
          configDir: input.configDir ?? null,
          tokenExpiresAt: input.tokenExpiresAt ?? null,
          baseUrl: input.baseUrl ?? null,
          dialect: input.dialect ?? null,
          modelAliases: input.modelAliases ?? null,
          supportedModels: input.supportedModels ?? null,
          windowTokenLimits: input.windowTokenLimits ?? null,
          providerPreferences: input.providerPreferences ?? null,
          vendProfile: input.vendProfile ?? null,
          ...(input.autoAddModels === undefined ? {} : { autoAddModels: input.autoAddModels }),
          ...(input.weight === undefined ? {} : { weight: input.weight }),
          ...(input.priority === undefined ? {} : { priority: input.priority }),
          ...(input.billing === undefined ? {} : { billing: input.billing }),
        })
        .returning()
      return required(rows[0], "create")
    },

    list: (filter) =>
      db.select().from(accounts).where(listFilter(filter)).orderBy(asc(accounts.createdAt)),

    listSummaries: (filter) =>
      db
        .select({
          id: accounts.id,
          label: accounts.label,
          provider: accounts.provider,
          status: accounts.status,
          lastUsedAt: accounts.lastUsedAt,
          createdAt: accounts.createdAt,
        })
        .from(accounts)
        .where(listFilter(filter))
        .orderBy(asc(accounts.createdAt)),

    findById: async (id) => {
      const rows = await db.select().from(accounts).where(eq(accounts.id, id)).limit(1)
      return rows[0]
    },

    findByIds: async (ids) => {
      if (ids.length === 0) return []
      return db
        .select()
        .from(accounts)
        .where(inArray(accounts.id, [...ids]))
    },

    listIds: async () => {
      const rows = await db.select({ id: accounts.id }).from(accounts)
      return rows.map((row) => row.id)
    },

    // Spread-per-field rather than a loop: an absent key must stay absent (never
    // written as NULL), and `null` must survive as the explicit "clear this
    // column". Only the field list restates itself; the rule stays typed.
    update: async (id, patch, now) => {
      const rows = await db
        .update(accounts)
        .set({
          ...(patch.label === undefined ? {} : { label: patch.label }),
          ...(patch.authMaterial === undefined ? {} : { authMaterial: patch.authMaterial }),
          ...(patch.configDir === undefined ? {} : { configDir: patch.configDir }),
          ...(patch.tokenExpiresAt === undefined ? {} : { tokenExpiresAt: patch.tokenExpiresAt }),
          ...(patch.baseUrl === undefined ? {} : { baseUrl: patch.baseUrl }),
          ...(patch.dialect === undefined ? {} : { dialect: patch.dialect }),
          ...(patch.modelAliases === undefined ? {} : { modelAliases: patch.modelAliases }),
          ...(patch.windowTokenLimits === undefined
            ? {}
            : { windowTokenLimits: patch.windowTokenLimits }),
          ...(patch.providerPreferences === undefined
            ? {}
            : { providerPreferences: patch.providerPreferences }),
          ...(patch.vendProfile === undefined ? {} : { vendProfile: patch.vendProfile }),
          ...(patch.egressProxy === undefined ? {} : { egressProxy: patch.egressProxy }),
          ...(patch.autoAddModels === undefined ? {} : { autoAddModels: patch.autoAddModels }),
          ...(patch.weight === undefined ? {} : { weight: patch.weight }),
          ...(patch.priority === undefined ? {} : { priority: patch.priority }),
          ...(patch.billing === undefined ? {} : { billing: patch.billing }),
          ...(patch.status === undefined ? {} : { status: patch.status }),
          updatedAt: now,
        })
        .where(eq(accounts.id, id))
        .returning()
      return rows[0]
    },

    delete: (id) =>
      withAdminMutationRetry(() =>
        db.transaction(async (tx) => {
          // Account cascades lock pools too. Either side of a concurrent pool edit can lose
          // deadlock detection; rollback this transaction/savepoint before retrying the delete.
          // Fence late FK-dependent session writes before clearing only this account's lineage.
          const held = await tx
            .select({ id: accounts.id })
            .from(accounts)
            .where(eq(accounts.id, id))
            .for("update")
          if (held.length === 0) return false
          await tx
            .update(sessions)
            .set({ accountId: null, sdkSessionId: null, lineageState: null })
            .where(eq(sessions.accountId, id))
          const rows = await tx.delete(accounts).where(eq(accounts.id, id)).returning({
            id: accounts.id,
          })
          return rows.length > 0
        }),
      ),

    updateStatus: setStatus,

    updateStatusWhen: async (id, from, to, now) => {
      // An empty guard admits nothing, and `in ()` is not a predicate postgres
      // accepts — returning early keeps "nothing may be overwritten" from
      // rendering as a statement that means something else.
      if (from.length === 0) return undefined
      const rows = await db
        .update(accounts)
        .set({ status: to, updatedAt: now })
        .where(and(eq(accounts.id, id), inArray(accounts.status, [...from])))
        .returning()
      return rows[0]
    },

    disable: (id, now) =>
      lifecycle.updateOperatorAccount({ id, patch: { status: "disabled" }, now }),

    markUsed: async (ids, at) => {
      if (ids.length === 0) return
      await db
        .update(accounts)
        // GREATEST, not assignment: concurrent replicas flush unordered batches, and a late
        // flush carrying an older instant must never walk the stamp backwards.
        // ISO string + explicit cast, never a raw `Date`: a value in a raw `sql` template has no
        // column, so drizzle applies no encoder and the driver fails to serialize the object at
        // bind time — the rule `usage-daily-repository.ts` states, violated here and caught only
        // in production.
        .set({
          lastUsedAt: sql`greatest(${accounts.lastUsedAt}, ${at.toISOString()}::timestamptz)`,
        })
        // `inArray` de-duplicates for us at the SQL level — one row updated per distinct id,
        // however many times it appeared in the batch. A stamp younger than the interval is left
        // alone: no row version is written at all, rather than one per flush.
        .where(
          and(
            inArray(accounts.id, [...new Set(ids)]),
            sql`(${accounts.lastUsedAt} is null or ${accounts.lastUsedAt} <= ${at.toISOString()}::timestamptz - make_interval(secs => ${lastUsedMinIntervalMs / 1000}::double precision))`,
          ),
        )
    },

    ...createBackgroundAccountEligibility(db),

    ...createQuotaWindowMutations(db),
    ...createObservedQuotaWindowMutation(db),

    listQuotaWindows: async (accountIds) => {
      // An empty set is a caller with nothing to hydrate, not a caller asking
      // for every window — `in ()` would be the second thing and is not meant.
      if (accountIds.length === 0) return []
      return db
        .select()
        .from(quotaWindows)
        .where(inArray(quotaWindows.accountId, [...accountIds]))
        .orderBy(asc(quotaWindows.accountId), asc(quotaWindows.window))
    },
  }
}

/** `undefined` (no WHERE) when the filter names nothing. */
function listFilter(filter: AccountListFilter | undefined): SQL | undefined {
  return and(
    filter?.status === undefined ? undefined : eq(accounts.status, filter.status),
    filter?.provider === undefined ? undefined : eq(accounts.provider, filter.provider),
  )
}

/**
 * An `insert ... returning` always yields its row; `undefined` here means the
 * statement did not run as written, which is a bug rather than a request
 * outcome — hence a plain Error, not a `RouterError`.
 */
function required<T>(row: T | undefined, operation: string): T {
  if (row === undefined) {
    throw new Error(`accountRepository.${operation}: statement returned no row`)
  }
  return row
}
