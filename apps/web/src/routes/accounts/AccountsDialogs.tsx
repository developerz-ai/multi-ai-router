import type { AccountView, ProviderConnectFlow, ProviderDescriptor } from "../../lib/api/types"
import { useCreateAccount, type useUpdateAccount } from "../../lib/queries/accounts"
import { AccountConnect } from "./AccountConnect"
import { AccountEditDialog } from "./AccountEditDialog"
import { AccountFormDialog } from "./AccountFormDialog"
import { ReconnectSequence } from "./ReconnectSequence"

export interface AccountsDialogsProps {
  readonly nowMs: number
  readonly accounts: readonly AccountView[]
  readonly providers: readonly ProviderDescriptor[]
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
}

/**
 * The Accounts page's add, edit, connect and reconnect dialogs, and the create write behind them.
 * Split from the route so the page reads as its layout; the open/close state stays with the page.
 * Disable and delete live with their own state in `useAccountRemoval`.
 */
export function AccountsDialogs(props: AccountsDialogsProps) {
  const create = useCreateAccount()

  const closeAdd = () => {
    create.reset()
    props.onCloseAdd()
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
    </>
  )
}
