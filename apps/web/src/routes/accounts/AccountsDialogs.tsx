import type { AccountView, ProviderConnectFlow, ProviderDescriptor } from "../../lib/api/types"
import {
  useCreateAccount,
  useDeleteAccount,
  type useUpdateAccount,
} from "../../lib/queries/accounts"
import { AccountConnect } from "./AccountConnect"
import { AccountDeleteDialog } from "./AccountDeleteDialog"
import { AccountDisableDialog } from "./AccountDisableDialog"
import { AccountEditDialog } from "./AccountEditDialog"
import { AccountFormDialog } from "./AccountFormDialog"
import type { usePoolMembership } from "./pool-membership"
import { ReconnectSequence } from "./ReconnectSequence"

export interface AccountsDialogsProps {
  readonly nowMs: number
  readonly accounts: readonly AccountView[]
  readonly providers: readonly ProviderDescriptor[]
  readonly pools: ReturnType<typeof usePoolMembership>
  readonly adding: boolean
  readonly onCloseAdd: () => void
  /** A new account whose provider has a sign-in goes straight to it. */
  readonly onCreated: (account: AccountView) => void
  readonly editing: AccountView | null
  readonly editingProvider: ProviderDescriptor | undefined
  /** Shared with the cards' Enable, whose error the page shows. */
  readonly update: ReturnType<typeof useUpdateAccount>
  readonly onCloseEdit: () => void
  readonly connecting: AccountView | null
  readonly connectingFlow: ProviderConnectFlow | null
  readonly onCloseConnect: () => void
  readonly reconnectQueue: readonly AccountView[] | null
  readonly reconnectFlow: ProviderConnectFlow | null
  readonly onCloseReconnect: () => void
  readonly pendingDisable: AccountView | null
  readonly onCloseDisable: () => void
  readonly pendingDelete: AccountView | null
  readonly onCloseDelete: () => void
  /** The label of an account whose credential cleanup was deferred, or null. */
  readonly onDeleted: (deferredLabel: string | null) => void
}

/**
 * Every dialog the Accounts page can open, and the create and delete writes behind them. Split from
 * the route so the page reads as its layout; the open/close state stays with the page.
 */
export function AccountsDialogs(props: AccountsDialogsProps) {
  const create = useCreateAccount()
  const remove = useDeleteAccount()

  const closeAdd = () => {
    create.reset()
    props.onCloseAdd()
  }
  const closeDelete = () => {
    remove.reset()
    props.onCloseDelete()
  }

  return (
    <>
      <AccountFormDialog
        busy={create.isPending}
        error={create.error}
        onClose={closeAdd}
        onSubmit={(input) =>
          create.mutate(input, {
            onSuccess: (account) => {
              closeAdd()
              props.onCreated(account)
            },
          })
        }
        open={props.adding}
        providers={props.providers}
      />

      <AccountEditDialog
        account={props.editing}
        busy={props.update.isPending}
        error={props.update.error}
        onClose={props.onCloseEdit}
        onSubmit={(patch) => {
          const target = props.editing
          if (target === null) return
          props.update.mutate({ id: target.id, patch }, { onSuccess: props.onCloseEdit })
        }}
        open={props.editing !== null}
        provider={props.editingProvider}
      />

      <AccountConnect
        account={props.connecting}
        connectFlow={props.connectingFlow}
        nowMs={props.nowMs}
        onClose={props.onCloseConnect}
      />

      <ReconnectSequence
        accounts={props.accounts}
        connectFlow={props.reconnectFlow}
        nowMs={props.nowMs}
        onClose={props.onCloseReconnect}
        open={props.reconnectQueue !== null}
        queue={props.reconnectQueue ?? []}
      />

      <AccountDisableDialog
        account={props.pendingDisable}
        onClose={props.onCloseDisable}
        onRetryPools={props.pools.retry}
        pools={props.pools.membership()}
      />

      <AccountDeleteDialog
        account={props.pendingDelete}
        busy={remove.isPending}
        error={remove.error}
        onClose={closeDelete}
        onRetryPools={props.pools.retry}
        pools={props.pools.membership()}
        onConfirm={(account) =>
          remove.mutate(account.id, {
            onSuccess: (result) => {
              props.onDeleted(result.cleanup === "deferred" ? account.label : null)
              closeDelete()
            },
          })
        }
      />
    </>
  )
}
