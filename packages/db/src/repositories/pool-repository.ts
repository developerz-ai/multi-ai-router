import type { RoutingPolicy } from "@multi-ai-router/core"
import { and, asc, eq, inArray, lte, notExists, type SQL, sql } from "drizzle-orm"
import type { DatabaseExecutor } from "../client"
import { type PoolMemberRow, type PoolRow, poolMembers, pools } from "../schema/pools"

/**
 * Repositories own SQL. Services call these methods and never write a query
 * inline — this file is the only place that knows `pools` and `pool_members`
 * are tables.
 *
 * Membership carries its own `weight` and `priority`: those are properties of
 * *that* membership, not of the account globally, which is why the routing
 * snapshot reads them from here and only falls back to the account's own values
 * (docs/idea/02-domain-model.md#pool).
 *
 * `overflowAccountId` is the pool's member of last resort. It is stored on the
 * pool rather than as a flagged membership row because it is deliberately
 * invisible to the routing policy until every ordinary member has filtered out.
 */
export interface PoolRepository {
  create(input: CreatePoolInput): Promise<PoolRow>
  /** Oldest first, so the admin list is stable across calls. */
  list(): Promise<PoolRow[]>
  findById(id: string): Promise<PoolRow | undefined>
  /** Name is unique per deployment; the service checks it before insert. */
  findByName(name: string): Promise<PoolRow | undefined>
  findByIds(ids: readonly string[]): Promise<PoolRow[]>
  /**
   * `undefined` when no pool has that id. Absent fields are left untouched. Advances
   * `updated_at`, the pool's revision (see `nextRevision`).
   */
  update(id: string, patch: UpdatePoolInput, now: Date): Promise<PoolRow | undefined>
  /** `true` when a row was removed. Membership and key bindings cascade. */
  delete(id: string): Promise<boolean>

  /**
   * Pools memberless since at or before `cutoff`, longest-empty first, at most `limit`. The
   * empty-pool reaper's candidates; it re-checks each one under the pool's row lock before acting.
   */
  listEmptySince(cutoff: Date, limit: number): Promise<PoolRow[]>

  listMembers(poolId: string): Promise<PoolMemberRow[]>
  /** Membership for several pools in one query — the admin list view. */
  listMembersForPools(poolIds: readonly string[]): Promise<PoolMemberRow[]>
  /** Pools an account belongs to. Used before a destructive account change. */
  listMembershipsForAccount(accountId: string): Promise<PoolMemberRow[]>
  /**
   * A whole-set edit (`PATCH` with `members`): the two statements run in one
   * transaction, so a pool is never briefly empty or half-updated. One-member
   * edits use `addMember`/`removeMember` instead.
   *
   * Delete-then-insert, so a member whose input omits `weight`/`priority` takes
   * the column default rather than what it carried a moment ago. That is why
   * `services/pools` resolves both before calling this and never passes a
   * half-stated member through.
   */
  replaceMembers(poolId: string, members: readonly PoolMemberInput[]): Promise<PoolMemberRow[]>
  /**
   * Adds one membership and advances the pool's revision, in one statement: no read of the
   * current set, so a concurrent add or remove is never undone (multi-ai-router#580).
   * `undefined` when the account is already a member; nothing is written then.
   */
  addMember(
    poolId: string,
    member: ResolvedPoolMember,
    now: Date,
  ): Promise<PoolMemberRow | undefined>
  /**
   * Removes one membership, advances the revision, and clears the overflow designation when it
   * named that account, in one statement. `undefined` when the account was not a member.
   */
  removeMember(poolId: string, accountId: string, now: Date): Promise<PoolMemberRow | undefined>
}

export interface CreatePoolInput {
  readonly name: string
  readonly policy?: RoutingPolicy
  readonly kind?: "inference" | "vend"
  readonly overflowAccountId?: string | null
  /** Absent takes the column default: off. */
  readonly freeTail?: boolean
  readonly members?: readonly PoolMemberInput[]
}

export interface UpdatePoolInput {
  readonly name?: string
  readonly policy?: RoutingPolicy
  /** Explicit classification; `undefined` leaves it as it is. */
  readonly kind?: "inference" | "vend"
  /** `null` clears the overflow account; `undefined` leaves it as it is. */
  readonly overflowAccountId?: string | null
  readonly freeTail?: boolean
}

export interface PoolMemberInput {
  readonly accountId: string
  /** Absent takes the column default — this row is written fresh, not patched. */
  readonly weight?: number
  readonly priority?: number
}

/** A membership with both tunings stated: `addMember` never lets a column default decide routing. */
export interface ResolvedPoolMember {
  readonly accountId: string
  readonly weight: number
  readonly priority: number
}

/** Raw-template rows: a data-modifying CTE has no column mapping, so names arrive snake_case. */
type RawPoolMemberRow = {
  readonly id: string
  readonly pool_id: string
  readonly account_id: string
  readonly weight: number
  readonly priority: number
  readonly created_at: Date | string
}

export function createPoolRepository(db: DatabaseExecutor): PoolRepository {
  return {
    create: async (input) => {
      const rows = await db
        .insert(pools)
        .values({
          name: input.name,
          ...(input.policy === undefined ? {} : { policy: input.policy }),
          kind: input.kind ?? "inference",
          overflowAccountId: input.overflowAccountId ?? null,
          ...(input.freeTail === undefined ? {} : { freeTail: input.freeTail }),
        })
        .returning()
      return required(rows[0], "create")
    },

    list: () => db.select().from(pools).orderBy(asc(pools.createdAt)),

    findById: async (id) => {
      const rows = await db.select().from(pools).where(eq(pools.id, id)).limit(1)
      return rows[0]
    },

    findByName: async (name) => {
      const rows = await db.select().from(pools).where(eq(pools.name, name)).limit(1)
      return rows[0]
    },

    findByIds: async (ids) => {
      if (ids.length === 0) return []
      return db
        .select()
        .from(pools)
        .where(inArray(pools.id, [...ids]))
    },

    update: async (id, patch, now) => {
      const rows = await db
        .update(pools)
        .set({
          ...(patch.name === undefined ? {} : { name: patch.name }),
          ...(patch.policy === undefined ? {} : { policy: patch.policy }),
          ...(patch.kind === undefined ? {} : { kind: patch.kind }),
          ...(patch.overflowAccountId === undefined
            ? {}
            : { overflowAccountId: patch.overflowAccountId }),
          ...(patch.freeTail === undefined ? {} : { freeTail: patch.freeTail }),
          updatedAt: nextRevision(now),
        })
        .where(eq(pools.id, id))
        .returning()
      return rows[0]
    },

    delete: async (id) => {
      const rows = await db.delete(pools).where(eq(pools.id, id)).returning({ id: pools.id })
      return rows.length > 0
    },

    listEmptySince: (cutoff, limit) =>
      db
        .select()
        .from(pools)
        .where(
          and(
            lte(pools.emptySince, cutoff),
            notExists(db.select().from(poolMembers).where(eq(poolMembers.poolId, pools.id))),
          ),
        )
        .orderBy(asc(pools.emptySince), asc(pools.id))
        .limit(limit),

    listMembers: (poolId) =>
      db
        .select()
        .from(poolMembers)
        .where(eq(poolMembers.poolId, poolId))
        .orderBy(asc(poolMembers.priority), asc(poolMembers.createdAt)),

    listMembersForPools: async (poolIds) => {
      if (poolIds.length === 0) return []
      return db
        .select()
        .from(poolMembers)
        .where(inArray(poolMembers.poolId, [...poolIds]))
        .orderBy(asc(poolMembers.priority), asc(poolMembers.createdAt))
    },

    listMembershipsForAccount: (accountId) =>
      db.select().from(poolMembers).where(eq(poolMembers.accountId, accountId)),

    replaceMembers: (poolId, members) =>
      db.transaction(async (tx) => {
        await tx.delete(poolMembers).where(eq(poolMembers.poolId, poolId))
        if (members.length === 0) return []
        return tx
          .insert(poolMembers)
          .values(
            members.map((member) => ({
              poolId,
              accountId: member.accountId,
              ...(member.weight === undefined ? {} : { weight: member.weight }),
              ...(member.priority === undefined ? {} : { priority: member.priority }),
            })),
          )
          .returning()
      }),

    addMember: async (poolId, member, now) => {
      const rows = await db.execute<RawPoolMemberRow>(sql`
        with added as (
          insert into pool_members (pool_id, account_id, weight, priority)
          values (${poolId}::uuid, ${member.accountId}::uuid, ${member.weight}::int,
            ${member.priority}::int)
          on conflict (pool_id, account_id) do nothing
          returning id, pool_id, account_id, weight, priority, created_at
        ), bumped as (
          update pools set updated_at = ${nextRevision(now)}
          where id = ${poolId}::uuid and exists (select 1 from added)
        )
        select * from added`)
      return memberRow(rows[0])
    },

    removeMember: async (poolId, accountId, now) => {
      const rows = await db.execute<RawPoolMemberRow>(sql`
        with removed as (
          delete from pool_members
          where pool_id = ${poolId}::uuid and account_id = ${accountId}::uuid
          returning id, pool_id, account_id, weight, priority, created_at
        ), bumped as (
          update pools set
            updated_at = ${nextRevision(now)},
            overflow_account_id = nullif(overflow_account_id, ${accountId}::uuid)
          where id = ${poolId}::uuid and exists (select 1 from removed)
        )
        select * from removed`)
      return memberRow(rows[0])
    },
  }
}

/**
 * `updated_at` is the pool's revision: the console sends back the one it loaded and a stale
 * one is refused (multi-ai-router#580). The clock alone cannot be trusted to move it — two
 * writes in one millisecond, or a clock that steps back — so every write moves it at least
 * one millisecond, the precision the revision is rendered at.
 */
function nextRevision(now: Date): SQL {
  return sql`greatest(${now.toISOString()}::timestamptz, ${pools.updatedAt} + interval '1 millisecond')`
}

function memberRow(row: RawPoolMemberRow | undefined): PoolMemberRow | undefined {
  if (row === undefined) return undefined
  return {
    id: row.id,
    poolId: row.pool_id,
    accountId: row.account_id,
    weight: row.weight,
    priority: row.priority,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  }
}

/**
 * An `insert ... returning` always yields its row; `undefined` here means the
 * statement did not run as written, which is a bug rather than a request
 * outcome — hence a plain Error, not a `RouterError`.
 */
function required<T>(row: T | undefined, operation: string): T {
  if (row === undefined) {
    throw new Error(`poolRepository.${operation}: statement returned no row`)
  }
  return row
}
