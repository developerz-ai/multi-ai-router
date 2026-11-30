import { Show } from "solid-js"
import { ConfirmDialog } from "../../components/ConfirmDialog"
import type { AccountView } from "../../lib/api/types"
import { deleteConsequences, type PoolMembership } from "./account-cells"
import { PoolsRetry } from "./PoolsRetry"

export interface AccountDeleteDialogProps {
  /** Null while nothing is pending — the dialog is not rendered. */
  readonly account: AccountView | null
  /** The pools it would leave, named with the member count each drops to — or not yet known. */
  readonly pools: PoolMembership
  /** Re-reads the pools after a failed read; the confirm stays locked until they load. */
  readonly onRetryPools: () => void
  readonly busy: boolean
  readonly error: unknown
  readonly onClose: () => void
  readonly onConfirm: (account: AccountView) => void
}

/**
 * Deleting an account, with exactly what breaks spelled out (`deleteConsequences`). The server's
 * refusal — a 409 naming every key whose scope this would narrow — lands in `error` and is
 * rendered verbatim by `ConfirmDialog`, which is the decisive sentence and never ours to soften.
 */
export function AccountDeleteDialog(props: AccountDeleteDialogProps) {
  return (
    <Show when={props.account}>
      {(account) => (
        <ConfirmDialog
          busy={props.busy}
          confirmLabel="Delete account"
          consequences={deleteConsequences(account(), props.pools)}
          error={props.error}
          onClose={props.onClose}
          // Locked until membership is known: the operator must see which pools lose it first.
          confirmDisabled={typeof props.pools === "string"}
          onConfirm={() => props.onConfirm(account())}
          open
          subject={account().label}
          title="Delete this account?"
        >
          <PoolsRetry onRetry={props.onRetryPools} pools={props.pools} />
        </ConfirmDialog>
      )}
    </Show>
  )
}
