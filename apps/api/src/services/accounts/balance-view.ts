import type { AccountBalanceRepository, AccountBalanceRow } from "@multi-ai-router/db"
import { httpDriver } from "../../providers"
import type { AdminResult } from "../admin/result"
import type { AccountsService } from "./service"
import type { AccountView } from "./view"

/**
 * The provider-stated prepaid balance of one account, as the console reads it. Three answers, never
 * collapsed: a provider that exposes no balance (`unsupported`), one that does but has not answered
 * this account yet (`unknown`), and a reading (`read`). The console prints "unknown" for the first two and never a
 * zero: a zero would read as "out of money" on an account nobody measured.
 */
export type AccountBalanceView =
  | { readonly kind: "unsupported" }
  | { readonly kind: "unknown" }
  | {
      readonly kind: "read"
      readonly amounts: readonly {
        readonly currency: string
        readonly available: number
      }[]
      readonly fetchedAt: string
      /** Older than two `balance_read` intervals: the last read failed or has not run since. */
      readonly stale: boolean
    }

/** Pure: one account's snapshot rows (any order, one stamp) as its view. */
export function toBalanceView(
  readable: boolean,
  rows: readonly AccountBalanceRow[],
  now: Date,
  staleAfterMs: number,
): AccountBalanceView {
  if (!readable) return { kind: "unsupported" }
  const fetchedAt = rows.reduce<Date | null>(
    (latest, row) => (latest === null || row.fetchedAt > latest ? row.fetchedAt : latest),
    null,
  )
  if (fetchedAt === null) return { kind: "unknown" }
  return {
    kind: "read",
    amounts: [...rows]
      .sort((a, b) => a.currency.localeCompare(b.currency))
      .map(({ currency, available }) => ({ currency, available })),
    fetchedAt: fetchedAt.toISOString(),
    stale: now.getTime() - fetchedAt.getTime() > staleAfterMs,
  }
}

/**
 * Whether this account's provider has a balance endpoint its credential may be sent to — the same
 * question `balance_read` asks of the warm catalog, asked of the stored view.
 */
export function isBalanceReadableView(view: AccountView): boolean {
  const read = httpDriver(view.provider)?.balanceRead
  if (read === undefined) return false
  const account = {
    id: view.id,
    provider: view.provider,
    baseUrl: view.baseUrl,
    dialect: view.dialect,
  }
  return read.url(account) !== null
}

export interface BalanceViewDeps {
  readonly balances: Pick<AccountBalanceRepository, "listForAccounts">
  /** Two `BALANCE_READ_INTERVAL_MINUTES`: one missed tick is tolerated, a dead endpoint is not. */
  readonly staleAfterMs: number
  readonly now: () => Date
}

/**
 * Adds `balance` to every account a read returns: one indexed query per list, admin plane only.
 * A decorator like `withAvailability`, applied to reads; a write returns the row it wrote.
 */
export function withBalance(service: AccountsService, deps: BalanceViewDeps): AccountsService {
  const overlay = async (views: readonly AccountView[]): Promise<AccountView[]> => {
    const ids = views.filter(isBalanceReadableView).map((view) => view.id)
    const rows = await deps.balances.listForAccounts(ids)
    const byAccount = Map.groupBy(rows, (row) => row.accountId)
    const now = deps.now()
    return views.map((view) => ({
      ...view,
      balance: toBalanceView(
        isBalanceReadableView(view),
        byAccount.get(view.id) ?? [],
        now,
        deps.staleAfterMs,
      ),
    }))
  }

  const overlayOne = async (
    result: AdminResult<AccountView>,
  ): Promise<AdminResult<AccountView>> => {
    if (!result.ok) return result
    const [view] = await overlay([result.value])
    return view === undefined ? result : { ok: true, value: view }
  }

  return {
    ...service,
    list: async (query) => {
      const result = await service.list(query)
      return result.ok ? { ok: true, value: await overlay(result.value) } : result
    },
    get: async (id) => overlayOne(await service.get(id)),
  }
}
