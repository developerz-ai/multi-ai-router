import type { VendAccountState, VendProfile } from "@multi-ai-router/core"
import type { AccountRow, PoolRow } from "@multi-ai-router/db"
import type { LeaseCandidate } from "./select"
import { vendStateOf } from "./state"
import type { LeaseServiceDeps, PoolVendStatus } from "./types"

/**
 * One pool's vend accounts as they stand now: durable status, the in-process cooldown, live lease
 * counts and the last balance read. What lease selection and the status endpoints both read, so an
 * app's status view and the selection never disagree.
 */
export interface VendMember {
  readonly row: AccountRow
  readonly state: VendAccountState
  readonly resetAt?: Date
  readonly activeLeases: number
  readonly balance?: number
}

export async function vendMembers(
  deps: Pick<LeaseServiceDeps, "vendAccounts" | "leases" | "cooling" | "balances">,
  pool: PoolRow,
  now: Date,
): Promise<VendMember[]> {
  const rows = await deps.vendAccounts.listForPool(pool.id)
  const ids = rows.map((row) => row.id)
  const [counts, balances] = await Promise.all([
    deps.leases.activeCounts(ids, now),
    deps.balances.listForAccounts(ids),
  ])
  return rows.map((row) => {
    const coolingUntil = deps.cooling.until(row.id, now)
    const state = vendStateOf(
      {
        status: row.status,
        hasCredential: row.authMaterial !== null,
        ...(coolingUntil === undefined ? {} : { coolingUntil }),
      },
      now,
    )
    const field = balanceField(row.vendProfile)
    const balance = balances.find((entry) => entry.accountId === row.id && entry.currency === field)
    return {
      row,
      state,
      ...(state === "cooling_down" && coolingUntil !== undefined ? { resetAt: coolingUntil } : {}),
      activeLeases: counts.get(row.id) ?? 0,
      ...(balance === undefined ? {} : { balance: balance.available }),
    }
  })
}

export function toCandidates(members: readonly VendMember[]): LeaseCandidate[] {
  return members.map((member) => ({
    id: member.row.id,
    state: member.state,
    activeLeases: member.activeLeases,
    ...(member.resetAt === undefined ? {} : { resetAt: member.resetAt }),
  }))
}

export function toPoolStatus(pool: PoolRow, members: readonly VendMember[]): PoolVendStatus {
  return {
    pool: pool.name,
    accounts: members.map((member) => ({
      accountId: member.row.id,
      label: member.row.label,
      state: member.state,
      ...(member.resetAt === undefined ? {} : { resetAt: member.resetAt.toISOString() }),
      activeLeases: member.activeLeases,
      ...(member.balance === undefined ? {} : { balance: member.balance }),
    })),
    ready: members.filter((member) => member.state === "ready").length,
  }
}

/** The `account_balances.currency` a vend balance is stored under: the profile's field name. */
export function balanceField(profile: VendProfile | null): string | undefined {
  return profile?.balance?.field
}
