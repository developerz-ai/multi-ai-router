import { createMemo, Show } from "solid-js"
import { ConfirmDialog } from "../../components/ConfirmDialog"
import { ErrorState } from "../../components/ErrorState"
import { Modal } from "../../components/Modal"
import { findProvider } from "../../lib/api/providers"
import type { AccountView, PoolView } from "../../lib/api/types"
import { loadedData } from "../../lib/loaded"
import { removalConsequences } from "../../lib/pool-actions"
import { useTestAccount, useUpdateAccount } from "../../lib/queries/accounts"
import { useRemovePoolMember } from "../../lib/queries/pools"
import { useProviders } from "../../lib/queries/providers"
import { AccountConnect } from "../accounts/AccountConnect"
import { AccountEditDialog } from "../accounts/AccountEditDialog"
import { AccountTestNow } from "../accounts/AccountTestNow"

/** Which member dialog is open. Ids, not objects: a poll must not strand a stale copy. */
export type MemberDialog =
  | { readonly kind: "edit" | "test" | "reconnect"; readonly accountId: string }
  | { readonly kind: "remove"; readonly poolId: string; readonly accountId: string }

export interface MemberDialogsProps {
  readonly dialog: MemberDialog | null
  readonly pools: readonly PoolView[]
  readonly accounts: readonly AccountView[]
  readonly nowMs: number
  readonly onClose: () => void
}

/**
 * The dialogs a member chip opens. The account ones are the accounts screen's own components, so
 * editing, testing or reconnecting from a pool is the same act as from `/accounts`.
 */
export function MemberDialogs(props: MemberDialogsProps) {
  const providers = useProviders()
  const update = useUpdateAccount()
  const test = useTestAccount()
  const removeMember = useRemovePoolMember()

  const account = createMemo(() => {
    const dialog = props.dialog
    return dialog === null
      ? null
      : (props.accounts.find((row) => row.id === dialog.accountId) ?? null)
  })
  const provider = () => {
    const current = account()
    return current === null
      ? undefined
      : findProvider(loadedData(providers) ?? [], current.provider)
  }
  const kindIs = (kind: MemberDialog["kind"]) => props.dialog?.kind === kind
  const connectFlow = () => provider()?.connectFlow ?? null
  // Which dialog a Reconnect needs is the provider's to say, so it waits for the catalog: an
  // unresolved provider is not one without a login flow, and guessing would open key editing on
  // a Claude subscription. A loaded provider with no flow is reconnected by replacing its key.
  const reconnectVia = (): "loading" | "failed" | "connect" | "edit" => {
    if (loadedData(providers) === undefined) return providers.isError ? "failed" : "loading"
    return connectFlow() === null ? "edit" : "connect"
  }
  const reconnecting = (via: ReturnType<typeof reconnectVia>) =>
    kindIs("reconnect") && reconnectVia() === via
  const editing = () => kindIs("edit") || reconnecting("edit")
  const removal = createMemo(() => {
    const dialog = props.dialog
    if (dialog?.kind !== "remove") return null
    const pool = props.pools.find((row) => row.id === dialog.poolId)
    const member = pool?.members.find((row) => row.accountId === dialog.accountId)
    return pool === undefined || member === undefined ? null : { pool, member }
  })

  const close = () => {
    update.reset()
    removeMember.reset()
    props.onClose()
  }

  return (
    <>
      <AccountEditDialog
        account={editing() ? account() : null}
        busy={update.isPending}
        error={update.error}
        onClose={close}
        onSubmit={(patch) => {
          const target = account()
          // solid-query 6 dropped `mutate(vars, { onSuccess })`: the call returns the mutation's
          // promise, so the dialog closes once the save settles. A refusal keeps it — it is
          // rendered from the mutation's own `error`.
          if (target !== null) {
            void update
              .mutate({ id: target.id, patch })
              .then(close)
              .catch(() => {})
          }
        }}
        open={editing() && account() !== null}
        provider={provider()}
      />

      <Show when={kindIs("test") ? account() : null}>
        {(target) => (
          <Modal onClose={close} open size="sm" title={`Test ${target().label}`}>
            <AccountTestNow
              accountId={target().id}
              accountLabel={target().label}
              busy={test.isPending}
              nowMs={props.nowMs}
              onTest={(input) => test.mutate(input)}
              transport={provider()?.transport}
            />
          </Modal>
        )}
      </Show>

      <AccountConnect
        account={reconnecting("connect") ? account() : null}
        connectFlow={connectFlow()}
        nowMs={props.nowMs}
        onClose={close}
      />

      <Show when={reconnecting("loading") || reconnecting("failed") ? account() : null}>
        {(target) => (
          <Modal onClose={close} open size="sm" title={`Reconnect ${target().label}`}>
            <Show
              fallback={
                <ErrorState
                  error={providers.error}
                  onRetry={() => void providers.refetch()}
                  retrying={providers.isFetching}
                  title="The provider list could not be loaded"
                />
              }
              when={reconnecting("loading")}
            >
              <p role="status">Loading this provider's sign-in…</p>
            </Show>
          </Modal>
        )}
      </Show>

      <Show when={removal()}>
        {(target) => (
          <ConfirmDialog
            busy={removeMember.isPending}
            confirmLabel="Remove from pool"
            consequences={removalConsequences(
              target().pool,
              target().member.accountId,
              props.accounts,
            )}
            error={removeMember.error}
            onClose={close}
            onConfirm={() => {
              void removeMember
                .mutate({ poolId: target().pool.id, accountId: target().member.accountId })
                .then(close)
                .catch(() => {}) // Rendered from the mutation's own `error`.
            }}
            open
            subject={target().member.label}
            title={`Remove from "${target().pool.name}"?`}
          />
        )}
      </Show>
    </>
  )
}
