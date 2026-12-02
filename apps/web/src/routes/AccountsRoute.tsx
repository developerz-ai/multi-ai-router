import type { AccountStatus } from "@multi-ai-router/core"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { QueryBoundary } from "../components/QueryBoundary"
import { TableSkeleton } from "../components/TableSkeleton"
import { matchesFilter } from "../lib/account-filters"
import { groupAccountsByProvider, poolNamesFor } from "../lib/account-groups"
import type { AccountSort } from "../lib/account-sort"
import { findProvider } from "../lib/api/providers"
import type { AccountView, ProviderConnectFlow } from "../lib/api/types"
import type { Lane } from "../lib/capacity-timeline"
import { createNow } from "../lib/clock"
import { loadedData } from "../lib/loaded"
import { createMediaQuery, SIDEBAR_QUERY } from "../lib/media"
import { useAllAccounts, useRecheckAllAccounts, useUpdateAccount } from "../lib/queries/accounts"
import { useProviders } from "../lib/queries/providers"
import { useTableUsage } from "../lib/queries/table-usage"
import styles from "./AccountsRoute.module.scss"
import { AccountCards } from "./accounts/AccountCards"
import { AccountsDialogs } from "./accounts/AccountsDialogs"
import { AccountsEmpty } from "./accounts/AccountsEmpty"
import { AccountsFilters } from "./accounts/AccountsFilters"
import { AccountsHeader } from "./accounts/AccountsHeader"
import { AccountsMobileList } from "./accounts/AccountsMobileList"
import { AccountsNotices } from "./accounts/AccountsNotices"
import { DeepLinkNotices } from "./accounts/DeepLinkNotices"
import { useAccountDeepLink } from "./accounts/deep-link"
import { ProviderGroup } from "./accounts/ProviderGroup"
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
  const [adding, setAdding] = createSignal(false)
  const [editing, setEditing] = createSignal<AccountView | null>(null)
  const [connecting, setConnecting] = createSignal<AccountView | null>(null)
  const [reconnectQueue, setReconnectQueue] = createSignal<readonly AccountView[] | null>(null)
  // Phone width is E's compact list (#593); a card opens in place under its lane.
  const wide = createMediaQuery(SIDEBAR_QUERY)
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const expand = (id: string, open: boolean) =>
    setExpanded((current) => {
      const next = new Set(current)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })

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

  const reconnect = (account: AccountView) =>
    connectFlowFor(account) === null ? openEdit(account) : setConnecting(account)
  // An out lane's own button on the phone list: Top up is the re-check, Reconnect the connect flow.
  const laneAction = (lane: Lane) =>
    lane.kind === "exhausted" ? row.onRecheck(lane.account.id) : reconnect(lane.account)

  // A component, not a call: a poll hands new account objects, and the grid must update in place
  // (focus, open menus, typed input) rather than be rebuilt.
  const Cards = (props: { readonly accounts: readonly AccountView[]; readonly label: string }) => (
    <AccountCards
      accounts={props.accounts}
      selectedId={detailId()}
      label={props.label}
      nowMs={now()}
      onConnect={setConnecting}
      onDelete={removal.setPendingDelete}
      onDisable={removal.setPendingDisable}
      onOpenDetail={(account) =>
        openDetail(
          account,
          document.activeElement instanceof HTMLElement ? document.activeElement : null,
        )
      }
      onDiscoverModels={row.onDiscoverModels}
      onEdit={openEdit}
      onEnable={(account) => update.mutate({ id: account.id, patch: { status: "active" } })}
      onRecheck={row.onRecheck}
      onTest={row.onTest}
      discoveringIds={row.discoveries.pending()}
      providerFor={providerFor}
      recheckingIds={row.rechecks.pending()}
      testingIds={row.tests.pending()}
      {...usage()}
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
      if (!wide()) expand(account.id, true)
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

      <AccountsFilters
        accounts={accountList()}
        folded={!wide()}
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
            <Show
              fallback={
                <AccountsMobileList
                  card={(account) => (
                    <Cards accounts={[account()]} label={`${account().label} details`} />
                  )}
                  expanded={expanded()}
                  fleet={accountList()}
                  nowMs={now()}
                  onAction={laneAction}
                  onToggle={(account) => expand(account.id, !expanded().has(account.id))}
                  shown={shown()}
                  sort={sort()}
                />
              }
              when={wide()}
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
                          <Cards accounts={group().accounts} label={`${group().name} accounts`} />
                        </ProviderGroup>
                      )}
                    </Show>
                  )}
                </For>
              </div>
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
        usageBucket={usage().usageBucket}
        usageLoading={usage().usageLoading}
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
