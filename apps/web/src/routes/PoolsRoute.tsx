import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { Button } from "../components/Button"
import { ConfirmDialog } from "../components/ConfirmDialog"
import { EmptyState } from "../components/EmptyState"
import { PageHeader } from "../components/PageHeader"
import { QueryBoundary } from "../components/QueryBoundary"
import { Skeleton } from "../components/Skeleton"
import type { PoolView } from "../lib/api/types"
import { createNow } from "../lib/clock"
import { loadedData } from "../lib/loaded"
import { deletePoolConsequences } from "../lib/pool-actions"
import { useAllAccounts, useRecheckAccount } from "../lib/queries/accounts"
import { useCreatePool, useDeletePool, usePools, useUpdatePool } from "../lib/queries/pools"
import { useKeys } from "../lib/queries/router-keys"
import styles from "./PoolsRoute.module.scss"
import type { MemberActions } from "./pools/MemberChip"
import { type MemberDialog, MemberDialogs } from "./pools/MemberDialogs"
import { PoolCard } from "./pools/PoolCard"
import { PoolFormDialog } from "./pools/PoolFormDialog"

/**
 * Pools: which accounts a key can reach through one name, and how the router picks between them.
 *
 * One card per pool. The figure that earns its place is **routable** — how many members are
 * eligible right now against how many are in the pool: a pool of five with one routable member is
 * a pool about to become an outage. The members are chips in the order the router tries them.
 */
export default function PoolsRoute() {
  const pools = usePools()
  const accounts = useAllAccounts()
  const keys = useKeys()
  const create = useCreatePool()
  const update = useUpdatePool()
  const remove = useDeletePool()
  const recheck = useRecheckAccount()
  const now = createNow()

  const [editingId, setEditingId] = createSignal<string | null>(null)
  const [formOpen, setFormOpen] = createSignal(false)
  const [deletingId, setDeletingId] = createSignal<string | null>(null)
  const [memberDialog, setMemberDialog] = createSignal<MemberDialog | null>(null)

  const poolList = () => loadedData(pools) ?? []
  const accountList = () => loadedData(accounts) ?? []
  // One map per poll, shared by every card and chip: lookups stay O(1) as the fleet grows.
  const poolsById = createMemo(() => new Map(poolList().map((pool) => [pool.id, pool] as const)))
  const accountsById = createMemo(
    () => new Map(accountList().map((account) => [account.id, account] as const)),
  )
  const poolById = (id: string | null): PoolView | null =>
    id === null ? null : (poolsById().get(id) ?? null)
  const editing = createMemo(() => poolById(editingId()))
  const deleting = createMemo(() => poolById(deletingId()))

  const openForm = (id: string | null) => {
    create.reset()
    update.reset()
    setEditingId(id)
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditingId(null)
  }

  // The palette links to ?pool=ID instead of reaching into component state.
  // Read it from window.location at mount, like the Accounts deep links: these
  // routes render standalone in unit tests, without a Router. Consume with a
  // history replace so Back or a refresh never reopens the editor.
  const poolLink = new URLSearchParams(window.location.search).get("pool")
  createEffect(() => {
    if (poolLink === null) return
    const list = pools.data
    if (list === undefined) return
    consumePoolParam()
    if (list.find((row) => row.id === poolLink) !== undefined) openForm(poolLink)
  })

  function consumePoolParam(): void {
    const params = new URLSearchParams(window.location.search)
    if (!params.has("pool")) return
    params.delete("pool")
    const search = params.toString()
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + (search === "" ? "" : `?${search}`) + window.location.hash,
    )
  }

  const closeDelete = () => {
    remove.reset()
    setDeletingId(null)
  }

  const memberActions: MemberActions = {
    onOpen: (accountId) => setMemberDialog({ kind: "edit", accountId }),
    onTest: (accountId) => setMemberDialog({ kind: "test", accountId }),
    onReconnect: (accountId) => setMemberDialog({ kind: "reconnect", accountId }),
    onRemove: (poolId, accountId) => setMemberDialog({ kind: "remove", poolId, accountId }),
    onRecheck: (accountId) => recheck.mutate(accountId),
    rechecking: (accountId) => recheck.isPending && recheck.variables === accountId,
  }

  // Cards are keyed by id, with the latest object looked up per render, so a poll never recreates
  // one: an open menu, popover or confirm survives the refetch.
  const poolIds = createMemo(() => poolList().map((pool) => pool.id))
  const latestPool = (id: string) => {
    let last: PoolView | undefined
    return (): PoolView => {
      last = poolById(id) ?? last
      if (last === undefined) throw new Error(`pool ${id} has no data`)
      return last
    }
  }

  const newPool = (
    <Button onClick={() => openForm(null)} tone="primary">
      New pool
    </Button>
  )

  return (
    <>
      <PageHeader
        actions={newPool}
        help="A pool turns a set of accounts into one addressable, more reliable thing a key points at."
        title="Pools"
      />

      <QueryBoundary
        errorTitle="Pools could not be loaded"
        loading={
          <div aria-busy="true" aria-label="Loading pools" class={styles.grid} role="status">
            <For each={[0, 1, 2]}>{() => <Skeleton height="9rem" />}</For>
          </div>
        }
        query={pools}
      >
        {(rows) => (
          <Show
            fallback={
              <EmptyState
                action={
                  <Button onClick={() => openForm(null)} tone="primary">
                    New pool
                  </Button>
                }
                description="Point a key at a pool instead of at one account and the router fails over between its members on your policy. A key scoped to 'all' works without any pool at all."
                icon="pools"
                title="No pools yet"
              />
            }
            when={rows().length > 0}
          >
            <div class={styles.grid}>
              <For each={poolIds()}>
                {(id) => {
                  const pool = latestPool(id)
                  return (
                    <PoolCard
                      accounts={accountsById()}
                      memberActions={memberActions}
                      nowMs={now()}
                      onDelete={setDeletingId}
                      onEdit={openForm}
                      pool={pool()}
                    />
                  )
                }}
              </For>
            </div>
          </Show>
        )}
      </QueryBoundary>

      <PoolFormDialog
        accounts={accountList()}
        busy={create.isPending || update.isPending}
        error={editing() === null ? create.error : update.error}
        onClose={closeForm}
        onReload={async () => {
          // The refused save is cleared only once the fresh pool is in hand: a failed refetch
          // leaves the conflict (and the dialog's draft) where they were.
          const fetched = await pools.refetch()
          if (fetched.isError) throw fetched.error
          update.reset()
        }}
        onSubmit={(input) => {
          const target = editing()
          if (target === null) {
            create.mutate(input, { onSuccess: closeForm })
            return
          }
          update.mutate({ id: target.id, patch: input }, { onSuccess: closeForm })
        }}
        open={formOpen()}
        pool={editing()}
      />

      <Show when={deleting()}>
        {(pool) => (
          <ConfirmDialog
            busy={remove.isPending}
            confirmLabel="Delete pool"
            consequences={deletePoolConsequences(pool(), loadedData(keys))}
            error={remove.error}
            onClose={closeDelete}
            onConfirm={() => remove.mutate(pool().id, { onSuccess: closeDelete })}
            open
            subject={pool().name}
            title="Delete this pool?"
          />
        )}
      </Show>

      <MemberDialogs
        accounts={accountList()}
        dialog={memberDialog()}
        nowMs={now()}
        onClose={() => setMemberDialog(null)}
        pools={poolList()}
      />
    </>
  )
}
