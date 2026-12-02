import type { AccountStatus } from "@multi-ai-router/core"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { QueryBoundary } from "../components/QueryBoundary"
import { TableSkeleton } from "../components/TableSkeleton"
import { matchesFilter } from "../lib/account-filters"
import { groupAccountsByProvider, poolNamesFor } from "../lib/account-groups"
import type { AccountSort } from "../lib/account-sort"
import { findProvider } from "../lib/api/providers"
import type { AccountView, ProviderConnectFlow } from "../lib/api/types"
import { createNow } from "../lib/clock"
import { loadedData } from "../lib/loaded"
import {
  useAllAccounts,
  useCreateAccount,
  useRecheckAllAccounts,
  useUpdateAccount,
} from "../lib/queries/accounts"
import { useProviders } from "../lib/queries/providers"
import { useTableUsage } from "../lib/queries/table-usage"
import styles from "./AccountsRoute.module.scss"
import { AccountCards } from "./accounts/AccountCards"
import { AccountConnect } from "./accounts/AccountConnect"
import { AccountEditDialog } from "./accounts/AccountEditDialog"
import { AccountFormDialog } from "./accounts/AccountFormDialog"
import { AccountsEmpty } from "./accounts/AccountsEmpty"
import { AccountsFilters } from "./accounts/AccountsFilters"
import { AccountsHeader } from "./accounts/AccountsHeader"
import { AccountsNotices } from "./accounts/AccountsNotices"
import { DeepLinkNotices } from "./accounts/DeepLinkNotices"
import { useAccountDeepLink } from "./accounts/deep-link"
import { ProviderGroup } from "./accounts/ProviderGroup"
import { usePoolMembership } from "./accounts/pool-membership"
import { ReconnectActions } from "./accounts/ReconnectActions"
import { ReconnectSequence } from "./accounts/ReconnectSequence"
import { useAccountRowActions } from "./accounts/row-actions"
import { SelectedAccountDetail } from "./accounts/SelectedAccountDetail"
import { SubscriptionBanner } from "./accounts/SubscriptionBanner"
import { useAccountDetail } from "./accounts/useAccountDetail"
import { useAccountRemoval } from "./accounts/useAccountRemoval"

/** Account CRUD, recovery controls and deletion cleanup outcomes. */
export default function AccountsRoute() {
  const now = createNow()
  const groupingNow = createNow(60_000)
  const [status, setStatus] = createSignal<AccountStatus | "">("")
  const [provider, setProvider] = createSignal("")
  const [sort, setSort] = createSignal<AccountSort>("soonest")
  const [adding, setAdding] = createSignal(false)
  const [editing, setEditing] = createSignal<AccountView | null>(null)
  const [connecting, setConnecting] = createSignal<AccountView | null>(null)
  const [reconnectQueue, setReconnectQueue] = createSignal<readonly AccountView[] | null>(null)

  const accounts = useAllAccounts()
  const pools = usePoolMembership()
  const removal = useAccountRemoval(pools.membership, pools.retry)
  const providers = useProviders()
  const providerList = () => loadedData(providers) ?? []
  const accountList = () => loadedData(accounts) ?? []

  const detail = useAccountDetail(() => loadedData(accounts))
  onCleanup(() => detail.dispose())
  const { detailId, openDetail, closeDetail } = detail

  const shown = () =>
    accountList().filter((row) => matchesFilter(row, { status: status(), provider: provider() }))
  const groups = createMemo(() => groupAccountsByProvider(shown(), groupingNow(), sort()))
  const groupOrder = createMemo(() => groups().map((group) => group.provider))
  const groupFor = (provider: string) => groups().find((group) => group.provider === provider)

  const providerFor = (account: AccountView | null | undefined) =>
    account === null || account === undefined
      ? undefined
      : findProvider(providerList(), account.provider)
  const connectFlowFor = (account: AccountView | null | undefined): ProviderConnectFlow | null =>
    providerFor(account)?.connectFlow ?? null

  const connectingFlow = createMemo(() => connectFlowFor(connecting()))
  const reconnectFlow = createMemo(() => connectFlowFor(reconnectQueue()?.[0]))

  const editingProvider = createMemo(() => providerFor(editing()))

  const usage = useTableUsage("account")

  const create = useCreateAccount()
  const update = useUpdateAccount()
  const row = useAccountRowActions(
    (id) => accountList().find((account) => account.id === id)?.label,
  )
  const recheckAll = useRecheckAllAccounts()

  const closeForm = () => {
    create.reset()
    setAdding(false)
  }
  const openEdit = (account: AccountView) => {
    update.reset()
    setEditing(account)
  }
  const closeEdit = () => {
    update.reset()
    setEditing(null)
  }

  const startReconnectAll = (queue: readonly AccountView[]) => {
    if (queue.length === 0) return
    setConnecting(null)
    setReconnectQueue(queue)
  }

  // Overview's links: a dead login opens its connect flow; an API key's "reconnect" is a rotation.
  const link = useAccountDeepLink({
    accounts: () => loadedData(accounts),
    providers: () =>
      loadedData(providers) !== undefined ? "ready" : providers.isError ? "failed" : "pending",
    onReconnect: (account) =>
      connectFlowFor(account) === null ? openEdit(account) : setConnecting(account),
    onEdit: openEdit,
    onReveal: (account) => {
      if (status() !== "" && status() !== account.status) setStatus("")
      if (provider() !== "" && provider() !== account.provider) setProvider("")
    },
  })

  return (
    <>
      <AccountsHeader
        onAdd={() => setAdding(true)}
        onRecheckAll={() => recheckAll.mutate()}
        recheckingAll={recheckAll.isPending}
      />

      <SubscriptionBanner
        accounts={accountList()}
        action={(health) => <ReconnectActions health={health()} onReconnect={startReconnectAll} />}
        nowMs={now()}
      />

      <AccountsNotices
        discover={row.discoveries}
        enableError={editing() === null ? update.error : null}
        labelFor={row.labelFor}
        recheck={row.rechecks}
        recheckAll={recheckAll}
        test={row.tests}
      />
      <DeepLinkNotices link={link} onRetryProviders={() => void providers.refetch()} />
      <Show when={detail.missingId()}>
        {(id) => <p role="status">Account {id()} not found.</p>}
      </Show>
      <removal.Notice />

      <AccountsFilters
        accounts={accountList()}
        onProvider={setProvider}
        onSort={setSort}
        onStatus={setStatus}
        provider={provider()}
        shown={shown().length}
        sort={sort()}
        status={status()}
      />

      <QueryBoundary
        errorTitle="Accounts could not be loaded"
        loading={<TableSkeleton label="Loading accounts" rows={5} />}
        query={accounts}
      >
        {() => (
          <Show
            fallback={
              <AccountsEmpty
                filtered={status() !== "" || provider() !== ""}
                onAdd={() => setAdding(true)}
                onClear={() => {
                  setStatus("")
                  setProvider("")
                }}
              />
            }
            when={groups().length > 0}
          >
            <div class={styles.groups}>
              <For each={groupOrder()}>
                {(provider) => (
                  <Show when={groupFor(provider)}>
                    {(group) => (
                      <ProviderGroup
                        group={group()}
                        nowMs={now()}
                        pools={poolNamesFor(pools.list(), group().accounts)}
                        onReconnectAll={startReconnectAll}
                      >
                        <AccountCards
                          accounts={group().accounts}
                          selectedId={detailId()}
                          label={`${group().name} accounts`}
                          nowMs={now()}
                          onConnect={setConnecting}
                          onDelete={removal.setPendingDelete}
                          onDisable={removal.setPendingDisable}
                          onOpenDetail={(account) => {
                            const opener =
                              document.activeElement instanceof HTMLElement
                                ? document.activeElement
                                : null
                            openDetail(account, opener)
                          }}
                          onDiscoverModels={row.onDiscoverModels}
                          onEdit={openEdit}
                          onEnable={(account) =>
                            update.mutate({ id: account.id, patch: { status: "active" } })
                          }
                          onRecheck={row.onRecheck}
                          onTest={row.onTest}
                          discoveringIds={row.discoveries.pending()}
                          providerFor={providerFor}
                          recheckingIds={row.rechecks.pending()}
                          testingIds={row.tests.pending()}
                          {...usage()}
                        />
                      </ProviderGroup>
                    )}
                  </Show>
                )}
              </For>
            </div>
          </Show>
        )}
      </QueryBoundary>

      <SelectedAccountDetail
        account={detail.selected()}
        discoveringIds={row.discoveries.pending()}
        nowMs={now()}
        onClose={closeDetail}
        onConnect={(target) => {
          closeDetail()
          setConnecting(target)
        }}
        onDiscoverModels={row.onDiscoverModels}
        onRecheck={row.onRecheck}
        onTest={row.onTest}
        provider={providerFor(detail.selected())}
        recheckingIds={row.rechecks.pending()}
        testingIds={row.tests.pending()}
        usage={usage().usage}
        usageBucket={usage().usageBucket}
        usageLoading={usage().usageLoading}
      />

      <AccountFormDialog
        busy={create.isPending}
        error={create.error}
        onClose={closeForm}
        onSubmit={(input) =>
          create.mutate(input, {
            onSuccess: (account) => {
              closeForm()
              if (connectFlowFor(account) !== null) setConnecting(account)
            },
          })
        }
        open={adding()}
        providers={providerList()}
      />

      <AccountEditDialog
        account={editing()}
        busy={update.isPending}
        error={update.error}
        onClose={closeEdit}
        onSubmit={(patch) => {
          const target = editing()
          if (target === null) return
          update.mutate({ id: target.id, patch }, { onSuccess: closeEdit })
        }}
        open={editing() !== null}
        provider={editingProvider()}
      />

      <AccountConnect
        account={connecting()}
        connectFlow={connectingFlow()}
        nowMs={now()}
        onClose={() => setConnecting(null)}
      />

      <ReconnectSequence
        accounts={accountList()}
        connectFlow={reconnectFlow()}
        nowMs={now()}
        onClose={() => setReconnectQueue(null)}
        open={reconnectQueue() !== null}
        queue={reconnectQueue() ?? []}
      />

      <removal.Dialogs />
    </>
  )
}
