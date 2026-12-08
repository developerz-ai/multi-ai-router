import { createSignal } from "solid-js"
import type { AccountView } from "../../lib/api/types"
import { useDeleteAccount } from "../../lib/queries/accounts"
import type { Accessor } from "../../lib/solid-compat"
import { AccountDeleteDialog } from "./AccountDeleteDialog"
import { AccountDeletionNotice } from "./AccountDeletionNotice"
import { AccountDisableDialog } from "./AccountDisableDialog"
import type { PoolMembership } from "./account-cells"

export function useAccountRemoval(membership: Accessor<PoolMembership>, retry: () => void) {
  const [deferredDeletionLabel, setDeferredDeletionLabel] = createSignal<string | null>(null)
  const [pendingDelete, setPendingDelete] = createSignal<AccountView | null>(null)
  const [pendingDisable, setPendingDisable] = createSignal<AccountView | null>(null)
  const remove = useDeleteAccount()

  const closeDelete = () => {
    remove.reset()
    setPendingDelete(null)
  }
  const Notice = () => (
    <AccountDeletionNotice
      label={deferredDeletionLabel()}
      onDismiss={() => setDeferredDeletionLabel(null)}
    />
  )
  const Dialogs = () => (
    <>
      <AccountDisableDialog
        account={pendingDisable()}
        onClose={() => setPendingDisable(null)}
        onRetryPools={retry}
        pools={membership()}
      />
      <AccountDeleteDialog
        account={pendingDelete()}
        busy={remove.isPending}
        error={remove.error}
        onClose={closeDelete}
        onRetryPools={retry}
        pools={membership()}
        onConfirm={(account) => {
          // v6 dropped `mutate(vars, { onSuccess })`: the follow-up rides the returned promise.
          // A failure is already rendered from the mutation's own `error`; the catch only keeps
          // this ignored chain off the unhandled-rejection log.
          void remove
            .mutate(account.id)
            .then((result) => {
              setDeferredDeletionLabel(result.cleanup === "deferred" ? account.label : null)
              closeDelete()
            })
            .catch(() => {})
        }}
      />
    </>
  )

  return { setPendingDelete, setPendingDisable, Notice, Dialogs }
}
