import type { AccountRow, AdminMutationScope, PoolMemberRow, PoolRow } from "@multi-ai-router/db"
import { AUDIT_KINDS, AUDIT_SUBJECTS, createAuditRecorder } from "../admin/audit"
import { mutationResult } from "../admin/mutation-result"
import { conflict, notFound, ok } from "../admin/result"
import { labelsOf, membershipChange } from "./audit-detail"
import { POOL_MEMBER_LIMIT } from "./schemas"
import type { PoolsService, PoolsServiceDeps } from "./service"
import { toPoolView } from "./view"

/**
 * One membership in or out (multi-ai-router#580). The write is a single repository statement
 * that never reads the current set, so two operators editing the same pool cannot undo each
 * other: an add survives a concurrent remove, and two removes from one snapshot both stick.
 *
 * The reads around it are for checks and the answer — the member cap, a precise refusal, the
 * audit row's labels, the rendered pool. The runner holds the pool's row lock and every
 * membership write takes it, so they agree with the write. Only the accounts the pool holds (plus
 * the one that changed) are loaded, never the whole fleet.
 */
export function createPoolMembership(
  deps: PoolsServiceDeps,
): Pick<PoolsService, "addMember" | "removeMember"> {
  return {
    addMember: async (id, body) => {
      const result = await mutationResult(() =>
        deps.mutations.run({ kind: "pool", id }, async (tx) => {
          const current = await tx.pools.findById(id)
          if (current === undefined) return notFound(`no pool with id "${id}"`)
          // By id in Postgres, so the uuid's case does not matter; `account.id` is canonical.
          const [account] = await tx.accounts.findByIds([body.accountId])
          if (account === undefined) return notFound(`no account with id "${body.accountId}"`)
          const held = await tx.pools.listMembers(id)
          if (held.some((member) => member.accountId === account.id)) {
            return alreadyMember(account, current)
          }
          if (held.length >= POOL_MEMBER_LIMIT) {
            return conflict(
              `pool "${current.name}" already holds ${POOL_MEMBER_LIMIT} members, the most a pool ` +
                `can hold. Remove one first.`,
              "pool_member_limit",
            )
          }
          // Absent tuning inherits the account's own, as a member added through `PATCH` does.
          const added = await tx.pools.addMember(
            id,
            {
              accountId: account.id,
              weight: body.weight ?? account.weight,
              priority: body.priority ?? account.priority,
            },
            deps.now(),
          )
          if (added === undefined) return alreadyMember(account, current)
          return ok(await afterWrite(tx, deps, current, account.id, ["members"]))
        }),
      )
      if (!result.ok) return result
      await deps.onCommitted(id, "update")
      return ok(toPoolView(result.value.pool, result.value.members, result.value.accounts))
    },

    removeMember: async (id, accountId) => {
      const result = await mutationResult(() =>
        deps.mutations.run({ kind: "pool", id }, async (tx) => {
          const current = await tx.pools.findById(id)
          if (current === undefined) return notFound(`no pool with id "${id}"`)
          const removed = await tx.pools.removeMember(id, accountId, deps.now())
          if (removed === undefined) {
            return notFound(`account "${accountId}" is not a member of pool "${current.name}"`)
          }
          // The statement cleared the overflow with the membership: an overflow is a member held
          // back, so it cannot outlive its membership (services/pools/service.ts, second rule).
          const fields =
            current.overflowAccountId === removed.accountId
              ? ["members", "overflowAccountId"]
              : ["members"]
          return ok(await afterWrite(tx, deps, current, removed.accountId, fields))
        }),
      )
      if (!result.ok) return result
      await deps.onCommitted(id, "update")
      return ok(toPoolView(result.value.pool, result.value.members, result.value.accounts))
    },
  }
}

function alreadyMember(account: AccountRow, pool: PoolRow) {
  return conflict(
    `account "${account.label}" is already a member of pool "${pool.name}"`,
    "already_member",
  )
}

/** Re-reads the pool the statement just wrote and records `pool.updated`, as a `PATCH` does. */
async function afterWrite(
  tx: AdminMutationScope,
  deps: PoolsServiceDeps,
  before: PoolRow,
  changed: string,
  fields: readonly string[],
): Promise<{
  pool: PoolRow
  members: PoolMemberRow[]
  accounts: ReadonlyMap<string, AccountRow>
}> {
  const pool = await tx.pools.findById(before.id)
  // The runner holds the pool's row lock, so the row the statement wrote is still there.
  if (pool === undefined) throw new Error(`pool ${before.id} vanished under its own row lock`)
  const members = await tx.pools.listMembers(before.id)
  const after = members.map((member) => member.accountId)
  const held = after.includes(changed) ? after.filter((id) => id !== changed) : [...after, changed]
  const accounts = new Map(
    (await tx.accounts.findByIds([...new Set([...after, changed])])).map((row) => [row.id, row]),
  )
  await createAuditRecorder(tx.audit, deps.logger).record({
    kind: AUDIT_KINDS.poolUpdated,
    subjectType: AUDIT_SUBJECTS.pool,
    subjectId: pool.id,
    detail: {
      name: pool.name,
      fields: [...fields],
      policyBefore: before.policy,
      policyAfter: pool.policy,
      ...membershipChange(held, after, labelsOf(accounts.values())),
    },
  })
  return { pool, members, accounts }
}
