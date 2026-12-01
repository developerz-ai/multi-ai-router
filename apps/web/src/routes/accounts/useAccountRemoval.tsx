import { type Accessor, createSignal } from "solid-js"
import type { AccountView } from "../../lib/api/types"
import { useDeleteAccount } from "../../lib/queries/accounts"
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

  return { setPendingDelete, setPendingDisable, Notice, Dialogs }
}
