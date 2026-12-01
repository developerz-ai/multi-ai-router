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
  useDeleteAccount,
  useRecheckAllAccounts,
  useUpdateAccount,
} from "../lib/queries/accounts"
import { useProviders } from "../lib/queries/providers"
import { useTableUsage } from "../lib/queries/table-usage"
import { describeLoginExpiry, isSubscriptionLogin } from "../lib/subscription-login"
import { NO_USAGE, type UsageRowSummary, usageFor } from "../lib/usage-index"
import styles from "./AccountsRoute.module.scss"
import { AccountCards } from "./accounts/AccountCards"
import { AccountConnect } from "./accounts/AccountConnect"
import { AccountDeleteDialog } from "./accounts/AccountDeleteDialog"
import { AccountDeletionNotice } from "./accounts/AccountDeletionNotice"
import { AccountDetail } from "./accounts/AccountDetail"
import { AccountDisableDialog } from "./accounts/AccountDisableDialog"
import { AccountEditDialog } from "./accounts/AccountEditDialog"
import { AccountFormDialog } from "./accounts/AccountFormDialog"
import { AccountsEmpty } from "./accounts/AccountsEmpty"
import { AccountsFilters } from "./accounts/AccountsFilters"
import { AccountsHeader } from "./accounts/AccountsHeader"
import { AccountsNotices } from "./accounts/AccountsNotices"
import { needsLogin } from "./accounts/account-cells"
import { DeepLinkNotices } from "./accounts/DeepLinkNotices"
import { useAccountDeepLink } from "./accounts/deep-link"
import { ProviderGroup } from "./accounts/ProviderGroup"
import { usePoolMembership } from "./accounts/pool-membership"
import { ReconnectActions } from "./accounts/ReconnectActions"
import { ReconnectSequence } from "./accounts/ReconnectSequence"
import { useAccountRowActions } from "./accounts/row-actions"
import { SubscriptionBanner } from "./accounts/SubscriptionBanner"
import { useAccountDetail } from "./accounts/useAccountDetail"

/** Account CRUD, recovery controls and deletion cleanup outcomes. */
export default function AccountsRoute() {
  const now = createNow()
  const groupingNow = createNow(60_000)
  const [status, setStatus] = createSignal<AccountStatus | "">("")
  const [provider, setProvider] = createSignal("")
  const [sort, setSort] = createSignal<AccountSort>("soonest")
  const [adding, setAdding] = createSignal(false)
  const [editing, setEditing] = createSignal<AccountView | null>(null)
  const [deferredDeletionLabel, setDeferredDeletionLabel] = createSignal<string | null>(null)
  const [pendingDelete, setPendingDelete] = createSignal<AccountView | null>(null)
  const [pendingDisable, setPendingDisable] = createSignal<AccountView | null>(null)
  const [connecting, setConnecting] = createSignal<AccountView | null>(null)
  /** The accounts a "Reconnect all" run walks, or null while none is running. */
  const [reconnectQueue, setReconnectQueue] = createSignal<readonly AccountView[] | null>(null)

  // Both filters run client-side over the whole fleet: the API's `?status=` misses live-only
  // states, and the chips count every provider, which a `?provider=` read cannot.
  const accounts = useAllAccounts()
  const pools = usePoolMembership()
  const providers = useProviders()
  const providerList = () => loadedData(providers) ?? []
  const accountList = () => loadedData(accounts) ?? []

  // `?account=<id>` is pane view state, distinct from the one-shot action links that
  // `useAccountDeepLink` consumes. The list stays mounted while the pane is open.
  const detail = useAccountDetail(() => accountList())
  onCleanup(() => detail.dispose())
  const { detailId, openDetail, closeDetail } = detail

  const selected = createMemo(() =>
    detailId() === null ? undefined : accountList().find((account) => account.id === detailId()),
  )
  const detailUsage = (): UsageRowSummary =>
    detailId() === null ? NO_USAGE : usageFor(usage().usage, detailId() ?? "")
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
  const remove = useDeleteAccount()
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
  const closeDelete = () => {
    remove.reset()
    setPendingDelete(null)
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
      <AccountDeletionNotice
        label={deferredDeletionLabel()}
        onDismiss={() => setDeferredDeletionLabel(null)}
      />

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
                          onDelete={setPendingDelete}
                          onDisable={setPendingDisable}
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

      <Show when={selected()}>
        {(account) => (
          <AccountDetail
            account={account()}
            discoveringIds={row.discoveries.pending()}
            loginLost={
              needsLogin(account(), providerFor(account())) ||
              (isSubscriptionLogin(account()) &&
                account().status !== "disabled" &&
                describeLoginExpiry(account(), now()).kind === "expired")
            }
            nowMs={now()}
            onClose={closeDetail}
            onConnect={(target) => {
              closeDetail()
              setConnecting(target)
            }}
            onDiscoverModels={row.onDiscoverModels}
            onRecheck={row.onRecheck}
            onTest={row.onTest}
            provider={providerFor(account())}
            recheckingIds={row.rechecks.pending()}
            testingIds={row.tests.pending()}
            usage={detailUsage()}
            usageBucket={usage().usageBucket}
            usageLoading={usage().usageLoading}
          />
        )}
      </Show>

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

      <AccountDisableDialog
        account={pendingDisable()}
        onClose={() => setPendingDisable(null)}
        onRetryPools={pools.retry}
        pools={pools.membership()}
      />

      <AccountDeleteDialog
        account={pendingDelete()}
        busy={remove.isPending}
        error={remove.error}
        onClose={closeDelete}
        onRetryPools={pools.retry}
        pools={pools.membership()}
        onConfirm={(account) =>
          remove.mutate(account.id, {
            onSuccess: (result) => {
              setDeferredDeletionLabel(result.cleanup === "deferred" ? account.label : null)
              closeDelete()
            },
          })
        }
      />
    </>
  )
}
