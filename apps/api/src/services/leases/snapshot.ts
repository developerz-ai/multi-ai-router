import type { VendAccountState, VendProfile } from "@multi-ai-router/core"
import type { AccountRow, KeyLeaseRepository, PoolRow } from "@multi-ai-router/db"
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

/** The pool's vend rows and their last balances: what `vendMembers` reads before any lock. */
export interface VendRows {
  readonly rows: readonly AccountRow[]
  /** `accountId` → `currency` → available. */
  readonly balances: ReadonlyMap<string, ReadonlyMap<string, number>>
}

export async function vendRows(
  deps: Pick<LeaseServiceDeps, "vendAccounts" | "balances">,
  pool: PoolRow,
): Promise<VendRows> {
  const rows = await deps.vendAccounts.listForPool(pool.id)
  const balances = new Map<string, Map<string, number>>()
  for (const entry of await deps.balances.listForAccounts(rows.map((row) => row.id))) {
    const byCurrency = balances.get(entry.accountId) ?? new Map<string, number>()
    byCurrency.set(entry.currency, entry.available)
    balances.set(entry.accountId, byCurrency)
  }
  return { rows, balances }
}

export async function vendMembers(
  deps: Pick<LeaseServiceDeps, "vendAccounts" | "leases" | "cooling" | "balances">,
  pool: PoolRow,
  now: Date,
): Promise<VendMember[]> {
  return membersOf(deps, await vendRows(deps, pool), deps.leases, now)
}

/** The rows joined with live lease counts — `counts` may be a locked transaction's. */
export async function membersOf(
  deps: Pick<LeaseServiceDeps, "cooling">,
  { rows, balances }: VendRows,
  counts: Pick<KeyLeaseRepository, "activeCounts">,
  now: Date,
): Promise<VendMember[]> {
  const active = await counts.activeCounts(
    rows.map((row) => row.id),
    now,
  )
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
    const balance = field === undefined ? undefined : balances.get(row.id)?.get(field)
    return {
      row,
      state,
      ...(state === "cooling_down" && coolingUntil !== undefined ? { resetAt: coolingUntil } : {}),
      activeLeases: active.get(row.id) ?? 0,
      ...(balance === undefined ? {} : { balance }),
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
