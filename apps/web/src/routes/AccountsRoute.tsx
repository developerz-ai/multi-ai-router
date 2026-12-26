import type { AccountStatus } from "@multi-ai-router/core"
import { createMemo, createSignal, onCleanup, Show } from "solid-js"
import { QueryBoundary } from "../components/QueryBoundary"
import { TableSkeleton } from "../components/TableSkeleton"
import { matchesFilter } from "../lib/account-filters"
import { groupAccountsByProvider, poolNamesFor } from "../lib/account-groups"
import type { AccountSort } from "../lib/account-sort"
import { type AccountViewMode, loadAccountView, storeAccountView } from "../lib/account-view"
import { findProvider } from "../lib/api/providers"
import type { AccountView, ProviderConnectFlow } from "../lib/api/types"
import type { Lane } from "../lib/capacity-timeline"
import { createNow } from "../lib/clock"
import { loadedData } from "../lib/loaded"
import { createMediaQuery, SIDEBAR_QUERY } from "../lib/media"
import { useAllAccounts, useRecheckAllAccounts, useUpdateAccount } from "../lib/queries/accounts"
import { useProviders } from "../lib/queries/providers"
import { useTableUsage } from "../lib/queries/table-usage"
import { createAccountSections } from "./accounts/AccountSections"
import { AccountsDialogs } from "./accounts/AccountsDialogs"
import { AccountsEmpty } from "./accounts/AccountsEmpty"
import { AccountsFilters } from "./accounts/AccountsFilters"
import { AccountsGroups } from "./accounts/AccountsGroups"
import { AccountsHeader } from "./accounts/AccountsHeader"
import { AccountsMobileList } from "./accounts/AccountsMobileList"
import { AccountsNotices } from "./accounts/AccountsNotices"
import { DeepLinkNotices } from "./accounts/DeepLinkNotices"
import { useAccountDeepLink } from "./accounts/deep-link"
import { createPhoneExpansion } from "./accounts/phone-expansion"
import { usePoolMembership } from "./accounts/pool-membership"
import { useAccountRowActions } from "./accounts/row-actions"
import { SelectedAccountDetail } from "./accounts/SelectedAccountDetail"
import { useAccountDetail } from "./accounts/useAccountDetail"
import { useAccountRemoval } from "./accounts/useAccountRemoval"

/** Account CRUD, recovery controls and deletion cleanup outcomes. */
export default function AccountsRoute() {
  const now = createNow()
  const groupingNow = createNow(60_000)
  const [status, setStatus] = createSignal<AccountStatus | "">("")
  const [provider, setProvider] = createSignal("")
  const [sort, setSort] = createSignal<AccountSort>("soonest")
  const [view, setView] = createSignal<AccountViewMode>(loadAccountView())
  const [adding, setAdding] = createSignal(false)
  const [editing, setEditing] = createSignal<AccountView | null>(null)
  const [connecting, setConnecting] = createSignal<AccountView | null>(null)
  const [reconnectQueue, setReconnectQueue] = createSignal<readonly AccountView[] | null>(null)
  // Phone width is E's compact list (#593); a card opens in place under its lane.
  const wide = createMediaQuery(SIDEBAR_QUERY)
  const phone = createPhoneExpansion()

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

  const update = useUpdateAccount()
  const row = useAccountRowActions(
    (id) => accountList().find((account) => account.id === id)?.label,
  )
  const recheckAll = useRecheckAllAccounts()

  const openEdit = (account: AccountView) => {
    update.reset()
    setEditing(account)
  }
  const closeEdit = () => {
    update.reset()
    setEditing(null)
  }

  // Editing the key is for a provider known to have no login. While the list is unread that is not
  // known, and the connect dialog says so and offers the retry.
  const reconnect = (account: AccountView) =>
    loadedData(providers) !== undefined && connectFlowFor(account) === null
      ? openEdit(account)
      : setConnecting(account)
  // An out lane's own button on the phone list: Top up is the re-check, Reconnect the connect flow.
  const laneAction = (lane: Lane) =>
    lane.kind === "exhausted" ? row.onRecheck(lane.account.id) : reconnect(lane.account)

  const { Cards, Rows } = createAccountSections({
    live: {
      selectedId: detailId,
      nowMs: now,
      discoveringIds: row.discoveries.pending,
      recheckingIds: row.rechecks.pending,
      testingIds: row.tests.pending,
    },
    usage,
    handlers: {
      onConnect: setConnecting,
      onDelete: removal.setPendingDelete,
      onDisable: removal.setPendingDisable,
      onDiscoverModels: row.onDiscoverModels,
      onEdit: openEdit,
      onEnable: (account) => update.mutate({ id: account.id, patch: { status: "active" } }),
      onRecheck: row.onRecheck,
      onTest: row.onTest,
      providerFor,
    },
    openDetail,
  })

  const empty = () => (
    <AccountsEmpty
      filtered={status() !== "" || provider() !== ""}
      onAdd={() => setAdding(true)}
      onClear={() => {
        setStatus("")
        setProvider("")
      }}
    />
  )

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
    onReconnect: reconnect,
    onEdit: openEdit,
    onReveal: (account) => {
      // On the phone list the card lives under its lane: open it so the link can focus it.
      if (!wide()) phone.reveal(account.id)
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

      {/* Nothing to filter, and before the first answer no count to state: a 0 would be a guess. */}
      <Show when={accountList().length > 0}>
        <AccountsFilters
          accounts={accountList()}
          folded={!wide()}
          onProvider={setProvider}
          onSort={setSort}
          onStatus={setStatus}
          onView={(next) => {
            setView(next)
            storeAccountView(next)
          }}
          provider={provider()}
          shown={shown().length}
          sort={sort()}
          status={status()}
          view={view()}
        />
      </Show>

      <QueryBoundary
        errorTitle="Accounts could not be loaded"
        loading={<TableSkeleton label="Loading accounts" rows={5} />}
        query={accounts}
      >
        {() => (
          <Show
            fallback={
              <AccountsMobileList
                card={(account) => (
                  <Cards accounts={[account()]} label={`${account().label} details`} />
                )}
                empty={empty()}
                expanded={phone.expanded()}
                fleet={accountList()}
                groups={groups()}
                nowMs={now()}
                onAction={laneAction}
                onReconnectAll={startReconnectAll}
                onToggle={(account) => phone.toggle(account.id)}
                orderNowMs={groupingNow()}
                revealed={phone.revealed()}
                sort={sort()}
              />
            }
            when={wide()}
          >
            <Show fallback={empty()} when={groups().length > 0}>
              <AccountsGroups
                groups={groups()}
                list={view() === "list"}
                nowMs={now()}
                onReconnectAll={startReconnectAll}
                poolsFor={(members) => poolNamesFor(pools.list(), members)}
              >
                {(group) => (
                  <Show
                    fallback={
                      <Cards accounts={group().accounts} label={`${group().name} accounts`} />
                    }
                    when={view() === "list"}
                  >
                    <Rows accounts={group().accounts} label={`${group().name} accounts`} />
                  </Show>
                )}
              </AccountsGroups>
            </Show>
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
        usageLoading={usage().usageLoading}
        usageTruncated={usage().usageTruncated}
      />

      <AccountsDialogs
        accounts={accountList()}
        adding={adding()}
        connecting={connecting()}
        connectingFlow={connectingFlow()}
        editing={editing()}
        editingProvider={editingProvider()}
        nowMs={now()}
        onCloseAdd={() => setAdding(false)}
        onCloseConnect={() => setConnecting(null)}
        onCloseEdit={closeEdit}
        onCloseReconnect={() => setReconnectQueue(null)}
        onCreated={(account) => {
          if (connectFlowFor(account) !== null) setConnecting(account)
        }}
        providers={providerList()}
        reconnectFlow={reconnectFlow()}
        reconnectQueue={reconnectQueue()}
        update={update}
      />

      <removal.Dialogs />
    </>
  )
}
